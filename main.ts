// Pump.fun 6h Paper Sprint — "burst-scalp + dip-ride" bot (original strategy).
//
// Idea: pump.fun coins live fast and die fast. Most of a coin's tradable life happens in its
// first minutes, and the curve's own tape tells you which launches have real buyers behind
// them. This bot trades two shapes and nothing else:
//
//   1. Launch burst — in a coin's first few slots after its CreateEvent, buy only when the
//      opening tape shows broad, real demand: several distinct non-creator buyers, net SOL
//      flowing in, the creator still holding (no creator sell), and the price already up
//      from its create price. A launch bundled by one wallet or dumped by its creator is
//      skipped outright.
//   2. Momentum continuation — on a mature coin (100-2000 slots old), buy only when the
//      last 120 slots show accelerating net inflow from several distinct buyers with the
//      price rising and sitting near its window high. One pyramid add is allowed while the
//      position is up and the flow is still positive.
//
// Every position is small (0.015 SOL, at most 0.03 SOL with the add) and exits fast: take
// profit at +12% of cost, a trailing stop once the position is +5%, a hard stop at -10%,
// a 120-slot time cap, and an immediate exit when the creator sells, a single large sell
// hits the tape, or short-term flow turns negative. Positions are never averaged down.
//
// Guardrail probes keep the run above the 20-coin / 0.01 SOL round-trip minimum: when the
// bot's own fills or coins lag a pace set in block time over the 6-hour window, it opens
// tiny 0.02 SOL probe round trips on liquid curves and sells them as soon as they land.
//
// Deterministic by construction: the only inputs are the batches the harness sends. No
// clock, no environment, no randomness, no I/O; iteration is over insertion-ordered maps
// fed by the batch stream, so two runs on the same input produce byte-identical replies.
//
// Runs as `node main.ts` on Node 22+ (the SDK shim is vendored beside it).

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
// Curve fees: 95 bps protocol + 30 bps creator = 1.25% of the trade, charged on each side.
const CURVE_FEE = 0.0125;
const BPS = 10_000;

// ---- tunable strategy constants (SOL units unless noted) ----
const STAKE_SOL = 0.015; // first buy of a position
const ADD_SOL = 0.015; // the single pyramid add
const MAX_POSITION_SOL = 0.03;
const MIN_BUY_SOL = 0.015; // smallest buy worth the 105k-lamport tx fee
const PROBE_SOL = 0.02; // guardrail probe buy
const MAX_MAIN_OPEN = 4; // of the 5 allowed open positions; the 5th slot is for probes
const MAX_EXPOSURE_SOL = 2.0; // most SOL at cost across all positions at once
const BUY_SLIP_BPS = 3000;
const SELL_SLIP_BPS = 10_000;

// Launch-burst entry (age in slots since CreateEvent).
const BURST_MAX_AGE = 8;
const BURST_MIN_BUYERS = 4;
const BURST_MIN_NET_SOL = 0.2;
const BURST_MAX_CREATOR_SHARE = 0.6; // creator's own buys / all buy SOL
const BURST_MIN_RUNUP = 0.05; // price now vs create price
const BURST_MIN_REAL_SOL = 1.0; // so the 1%-of-reserve size cap allows >= 0.01 SOL

// Momentum-continuation entry.
const MOM_MIN_AGE = 100;
const MOM_MAX_AGE = 2000;
const MOM_WINDOW = 120; // slots
const MOM_MIN_NET_SOL = 0.5;
const MOM_MIN_BUYS = 6;
const MOM_MIN_BUYERS = 5;
const MOM_MIN_UP = 0.05;
const MOM_MAX_UP = 0.8;
const MOM_NEAR_HIGH = 0.95;
const MOM_MIN_REAL_SOL = 2.0;
const MOM_MAX_REAL_SOL = 80.0;

// Exits.
const TAKE_PROFIT = 0.12; // value >= cost * 1.12
const TRAIL_ARM = 0.05; // trailing stop arms once peak >= cost * 1.05
const TRAIL = 0.1; // sell once value < peak * (1 - 0.10)
const STOP_LOSS = 0.10; // value <= cost * 0.90
const MAX_HOLD_SLOTS = 120;
const FADE_WINDOW = 40; // slots
const FADE_NET_SOL = -0.3; // exit when net flow over the fade window is below this
const BIG_SELL_SOL = 3.0; // a single sell this big exits the position at once

const COOLDOWN_SLOTS = 200;
const MAX_ENTRIES_PER_COIN = 2;

// Guardrail pacing: the run must end with round trips on >= 20 coins.
const TARGET_COINS = 30;
const TARGET_FILLS = 300;
const PACE_SECS = 21_600; // 6 hours
const MAX_PROBES_OPEN = 1;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  creatorBuySol: number;
  creatorSold: boolean;
  firstPrice: number;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number; // SOL sent in buys (fees included)
  filled: boolean;
  exiting: boolean;
  adds: number;
  lastAddPrice: number;
  lastValue: number;
  mode: 'burst' | 'momentum';
}

function newTape(): Tape {
  return {
    created: null,
    creator: null,
    creatorBuySol: 0,
    creatorSold: false,
    firstPrice: -1,
    trades: [],
    entries: 0,
    lastExit: -1e12,
  };
}

/** Price of one token in SOL from virtual reserves (quote per token). */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while the buy is pending, true once selling. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = newTape();
    tapes.set(mint, t);
  }
  return t;
}

/** Net recorded SOL (buys minus sells) on a tape over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/**
 * Liquidation value of a position in SOL: constant-product sale of the tokens held,
 * curve fee deducted, plus one tx fee. Mirrors what the harness pays on a sell fill.
 */
function positionValue(state: BotState, batch: Batch, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const mark = batch.marks.find((m) => m.mint === mint);
  const vq = mark ? BigInt(mark.virtual_quote_reserves) : curve.virtual_quote_reserves;
  const vt = mark ? BigInt(mark.virtual_token_reserves) : curve.virtual_token_reserves;
  if (vt === 0n || vq === 0n) return 0;
  const out = (Number(tokens) * Number(vq)) / (Number(vt) + Number(tokens));
  return (out / LAMPORTS) * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const bigSell = new Set<Pubkey>();
    const traded = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.created = e.slot;
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (t.firstPrice < 0) t.firstPrice = price;
        t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        traded.add(e.mint);
        if (t.creator !== null && e.user === t.creator) {
          if (e.is_buy) t.creatorBuySol += sol;
          else t.creatorSold = true;
        }
        if (!e.is_buy && sol >= BIG_SELL_SOL) bigSell.add(e.mint);
      }
    }
    // Trim tapes to the longest lookback we use, plus a margin.
    const keep = Math.max(MOM_WINDOW, FADE_WINDOW, MOM_MAX_AGE) + 10;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;

    // ---- exits first ----
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const value = positionValue(state, batch, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const t = tapeOf(mint);
      let exit = h.exiting;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && value <= cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD_SLOTS) exit = true;
      if (!exit && t.creatorSold) exit = true;
      if (!exit && bigSell.has(mint)) exit = true;
      if (!exit && flow(t, now, FADE_WINDOW) < FADE_NET_SOL) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    }

    // ---- probe sells: dump a landed probe at once ----
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      if (!selling) probes.set(mint, true);
    }

    // ---- entries and the single pyramid add ----
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = MAX_MAIN_OPEN - held.size;
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }

    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= MAX_ENTRIES_PER_COIN || now - t.lastExit < COOLDOWN_SLOTS) continue;
        const age = t.created === null ? -1 : now - t.created;
        let mode: 'burst' | 'momentum' | null = null;
        if (age >= 0 && age <= BURST_MAX_AGE) {
          // Launch burst: broad early demand, creator still holding.
          let buySol = 0;
          let buys = 0;
          const buyers = new Set<string>();
          for (const tr of t.trades) {
            if (!tr.buy) continue;
            buySol += tr.sol;
            buys++;
            if (tr.user !== t.creator) buyers.add(tr.user);
          }
          const net = flow(t, now, BURST_MAX_AGE + 1);
          if (
            buys >= BURST_MIN_BUYERS &&
            buyers.size >= BURST_MIN_BUYERS &&
            net >= BURST_MIN_NET_SOL &&
            !t.creatorSold &&
            t.creatorBuySol <= BURST_MAX_CREATOR_SHARE * buySol &&
            t.firstPrice > 0 &&
            price >= t.firstPrice * (1 + BURST_MIN_RUNUP) &&
            rqSol >= BURST_MIN_REAL_SOL
          ) {
            mode = 'burst';
          }
        } else if (age >= MOM_MIN_AGE && age <= MOM_MAX_AGE) {
          // Momentum continuation: accelerating inflow, price near its window high.
          if (rqSol >= MOM_MIN_REAL_SOL && rqSol <= MOM_MAX_REAL_SOL) {
            const from = now - MOM_WINDOW;
            const mid = now - MOM_WINDOW / 2;
            let buySol = 0;
            let sellSol = 0;
            let buys = 0;
            let netOld = 0;
            let netNew = 0;
            let startPrice = -1;
            let high = 0;
            let last = 0;
            const buyers = new Set<string>();
            for (const tr of t.trades) {
              if (tr.slot <= from) {
                startPrice = tr.price;
                continue;
              }
              if (startPrice < 0) startPrice = tr.price;
              const signed = tr.buy ? tr.sol : -tr.sol;
              if (tr.slot <= mid) netOld += signed;
              else netNew += signed;
              if (tr.buy) {
                buySol += tr.sol;
                buys++;
                buyers.add(tr.user);
              } else {
                sellSol += tr.sol;
              }
              if (tr.price > high) high = tr.price;
              last = tr.price;
            }
            const net = buySol - sellSol;
            if (
              buys >= MOM_MIN_BUYS &&
              buyers.size >= MOM_MIN_BUYERS &&
              net >= MOM_MIN_NET_SOL &&
              startPrice > 0 &&
              last / startPrice - 1 >= MOM_MIN_UP &&
              last / startPrice - 1 <= MOM_MAX_UP &&
              last >= high * MOM_NEAR_HIGH &&
              netNew > 0 &&
              netNew >= netOld &&
              !t.creatorSold
            ) {
              mode = 'momentum';
            }
          }
        }
        if (mode === null) continue;
        let amount = Math.min(STAKE_SOL, capSol, MAX_EXPOSURE_SOL - exposure);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < MIN_BUY_SOL) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + txSol;
        exposure += amount;
        held.set(mint, {
          opened: now,
          peakValue: 0,
          invested: amount,
          filled: false,
          exiting: false,
          adds: 0,
          lastAddPrice: price,
          lastValue: 0,
          mode,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        // One pyramid add on a momentum position that is up and still attracting flow.
        if (h.mode !== 'momentum' || h.exiting || !h.filled || h.adds >= 1) continue;
        if (h.invested >= MAX_POSITION_SOL - MIN_BUY_SOL) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastAddPrice * 1.1) continue;
        if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 1.05) continue;
        if (flow(t, now, MOM_WINDOW) < 0.3) continue;
        let amount = Math.min(ADD_SOL, MAX_POSITION_SOL - h.invested, capSol, MAX_EXPOSURE_SOL - exposure);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < MIN_BUY_SOL) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + txSol;
        exposure += amount;
        h.invested += amount;
        h.adds++;
        h.lastAddPrice = price;
      }
    }

    // ---- guardrail pacing: open a probe when fills or coins lag the pace ----
    if (probes.size < MAX_PROBES_OPEN && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
      if (needCoins || needFills) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES_OPEN) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < 2) continue;
          if (free < PROBE_SOL + 2 * txSol) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
          probes.set(mint, false);
          free -= PROBE_SOL + txSol;
        }
      }
    }
    return orders;
  },
});
