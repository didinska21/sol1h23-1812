// Tidegate Ladder — a causal, deterministic paper bot for hourly Solana bars.
//
// Idea, in one breath: start with broad beta so a rally that begins at the
// opening bell is not missed, then let a tide gauge decide how much of the
// book stays in the water. Every 18 bars the gauge reads the median 4-bar
// and 12-bar returns across the universe plus breadth (the share of symbols
// rising over 4 bars) and sets one of four exposure rungs: 5% (cold),
// 25% (cool), 65% (warm), 97% (hot). In warm/hot water the book tilts to
// the five strongest momentum names, keeping existing holders that are
// still near the front so the book does not churn. In cold water it holds
// only a washout ladder: names at least 5% below their 24-bar high that
// have started rebounding over the last 3 bars. A 2%-of-equity no-trade
// band keeps fees (10 bps + 5 bps slippage a side) from eating the edge:
// turnover is a cost, not a strategy.
//
// Everything is computed from bars already seen; nothing reads the future,
// the clock, or any random source, so two runs produce identical orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_WEIGHT = 0.63; // opening beta, split evenly, gated 4 bars later
const FIRST_GATE = 4; // first regime decision, in tradable bars
const GATE_EVERY = 18; // bars between regime decisions after that
const FAST = 4;
const SLOW = 12;
const RUNGS = [0.05, 0.25, 0.65, 0.97]; // cold / cool / warm / hot exposure
const HOT_SCORE = 0.7;
const COLD_SCORE = -0.7;
const TOP_N = 5;
const TILT = 0.1;
const WASHOUT_DEPTH = 0.05;
const BAND = 0.02; // no-trade band, fraction of equity
const MAX_WEIGHT = 0.245; // stay a hair under the 25% weight cap
const SLIPPAGE_BPS = 10_000;

/** Close history per symbol, oldest first, only bars already received. */
const history = new Map<string, number[]>();
/** Target weights from the latest gate, retried briefly while sells settle. */
let pending: Map<string, number> | null = null;
let pendingAge = 0;
let probed = false;

function ret(symbol: string, bars: number): number | null {
  const h = history.get(symbol);
  if (!h || h.length <= bars) return null;
  return h[h.length - 1] / h[h.length - 1 - bars] - 1;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function depthFromHigh(symbol: string): number {
  const h = history.get(symbol)!;
  const window = h.slice(-24);
  return 1 - h[h.length - 1] / Math.max(...window);
}

/** Decide target weights at a gate bar from past bars only. */
function gateTargets(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const fast = new Map<string, number>();
  const slow = new Map<string, number>();
  for (const symbol of symbols) {
    const f = ret(symbol, FAST) ?? 0;
    fast.set(symbol, f);
    slow.set(symbol, ret(symbol, SLOW) ?? f);
  }
  const breadth = symbols.filter((s) => fast.get(s)! > 0).length / symbols.length;
  const score =
    median(symbols.map((s) => fast.get(s)!)) * 100 +
    0.45 * median(symbols.map((s) => slow.get(s)!)) * 100 +
    (breadth - 0.5) * 1.6;
  const rung = score > HOT_SCORE ? 3 : score > 0.1 ? 2 : score > COLD_SCORE ? 1 : 0;
  const exposure = RUNGS[rung];

  const momentum = new Map(symbols.map((s) => [s, fast.get(s)! * 100 + 0.55 * slow.get(s)! * 100]));
  const ranked = [...symbols].sort((a, b) => momentum.get(b)! - momentum.get(a)!);
  const equity = Number(state.equity);
  const weights = new Map<string, number>(symbols.map((s) => [s, 0]));

  if (rung >= 2) {
    // Warm/hot: ride beta, tilted to leaders; keep holders still near front.
    const holders = symbols.filter((s) => {
      const p = state.positions.get(s);
      return p !== undefined && equity > 0 && Number(state.value(s, p.qty)) > 0.03 * equity;
    });
    const keep = holders.filter((s) => ranked.slice(0, 6).includes(s) && momentum.get(s)! > -1.5);
    const chosen = [...new Set([...keep, ...ranked])].slice(0, TOP_N);
    for (const s of chosen) {
      if (momentum.get(s)! > -0.8) weights.set(s, Math.max(0.35, 1 + momentum.get(s)! * TILT));
    }
  } else if (rung === 1) {
    // Cool: only proven strength plus confirmed washouts, small.
    for (const s of ranked.slice(0, 4)) {
      if (momentum.get(s)! > 0.2) weights.set(s, 1);
    }
    for (const s of symbols) {
      if (depthFromHigh(s) > WASHOUT_DEPTH && (ret(s, 3) ?? 0) > 0) {
        weights.set(s, weights.get(s)! + 0.7);
      }
    }
  } else {
    // Cold: near cash; a small ladder into the deepest confirmed washouts.
    const candidates = symbols
      .filter((s) => depthFromHigh(s) > WASHOUT_DEPTH && (ret(s, 3) ?? 0) > 0)
      .sort((a, b) => depthFromHigh(b) - depthFromHigh(a))
      .slice(0, 3);
    for (const s of candidates) weights.set(s, 0.5 + depthFromHigh(s) * 6);
  }

  const total = [...weights.values()].reduce((a, b) => a + b, 0);
  const targets = new Map<string, number>();
  for (const s of symbols) {
    targets.set(s, total > 0 ? Math.min(MAX_WEIGHT, (exposure * weights.get(s)!) / total) : 0);
  }
  if (total <= 0) {
    // Nothing qualifies: sit in cash, but keep a token ladder probe in the
    // two deepest names so a turn is not watched from the shore.
    const deepest = [...symbols].sort((a, b) => depthFromHigh(b) - depthFromHigh(a)).slice(0, 2);
    for (const s of deepest) targets.set(s, 0.035);
  }
  return targets;
}

/** Turn target weights into orders, respecting the no-trade band and cash. */
function ordersFor(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = state.equity;
  const band = (equity * BigInt(Math.round(BAND * 10_000))) / 10_000n;
  const minTrade = band > 30_000_000n ? band : 30_000_000n; // $30 floor
  let cashLeft = state.cash;

  for (const [symbol, targetWeight] of targets) {
    const position = state.positions.get(symbol);
    if (!position) continue;
    const current = state.value(symbol, position.qty);
    const target = (equity * BigInt(Math.round(targetWeight * 10_000))) / 10_000n;
    if (current - target > minTrade && current > 0n) {
      const sellQty = (position.qty * (current - target)) / current;
      if (sellQty > 0n) orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  for (const [symbol, targetWeight] of targets) {
    const position = state.positions.get(symbol);
    const current = position ? state.value(symbol, position.qty) : 0n;
    const target = (equity * BigInt(Math.round(targetWeight * 10_000))) / 10_000n;
    if (target - current > minTrade && cashLeft > 0n) {
      const spend = target - current < cashLeft ? target - current : cashLeft;
      if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
        cashLeft -= spend;
      }
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      const h = history.get(symbol) ?? [];
      if (close !== null) h.push(Number(close));
      history.set(symbol, h);
    }
    if (state.warmingUp) return [];

    const tradable = batch.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);

    if (!probed) {
      probed = true;
      if (history.get(symbols[0])!.length <= 1) {
        // No warm-up history: open with diversified beta, gate it soon.
        pending = new Map(symbols.map((s) => [s, PROBE_WEIGHT / symbols.length]));
        pendingAge = 0;
        return ordersFor(state, pending);
      }
      pending = gateTargets(state);
      pendingAge = 0;
      return ordersFor(state, pending);
    }

    const isGate = tradable >= FIRST_GATE && (tradable - FIRST_GATE) % GATE_EVERY === 0;
    if (isGate) {
      pending = gateTargets(state);
      pendingAge = 0;
      return ordersFor(state, pending);
    }
    // Retry the gate's targets for two more bars: sell proceeds land a bar
    // after the sell order, and the buys they fund should not wait 18 bars.
    if (pending !== null && pendingAge < 2) {
      pendingAge += 1;
      return ordersFor(state, pending);
    }
    return [];
  },
});
