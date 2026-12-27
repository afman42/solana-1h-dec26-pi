// Donchian breakout with range-normalised strength, 1H bars, long only.
// Why: plain momentum chases late; strength/ATR + location + vol-scaled drift ranks fresh,
// orderly breakouts, while trailing stops and a SOL/WETH trend tilt cut exposure in falling tape.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Order } from './vendor/makefun-bars.ts';

const EPS = 1e-9;
const REBALANCE_EVERY = 4; // tradable bars between target recomputations; 4 beats 6 on dev set (-1.05% vs -1.12%)
const MIN_BARS = 20; // enough for 18-bar channel, EMA12 and 12-bar vol
const TOP_N = 2; // max new candidates held
const HYST_RANK = 4; // held names may stay while still top 4
const TRAIL = 0.965; // trailing stop off peak close since buy
const EMA_BREAK = 0.99; // exit if close below EMA12 * EMA_BREAK with a weak 3-bar return
const MIN_RET3_EXIT = -0.015; // 3-bar log return floor paired with EMA_BREAK
const PENDING_MAX_AGE = 1; // pending buys only live one batch, then expire
const BUY_SLIP = 500; // bps, buys
const SELL_SLIP = 500; // bps, normal rebalance sells
const EXIT_SLIP = 700; // bps, trailing/EMA breakdown exits
const MAX_IMPACT_BPS = 200n; // reduce/skip buy if pool impact would exceed this

interface Hist {
  c: number[]; // closes, human price
  h: number[]; // highs
  l: number[]; // lows
}

interface Signal {
  score: number;
  strength: number;
  location: number;
  ema12: number;
  ret3: number;
  ret6: number;
  vol6: number;
  vol12: number;
  candidate: boolean;
}

const hists = new Map<string, Hist>();
const entryPeak = new Map<string, number>(); // peak close since buy, reset when flat
let pending: { symbol: string; weight: number }[] = [];
let pendingAge = 0;
let tradableBars = 0;
let lastRebalanceBar = -999;

function ensureHist(state: BarsState): void {
  for (const s of state.hello.symbols) if (!hists.has(s.symbol)) hists.set(s.symbol, { c: [], h: [], l: [] });
}

/** Append this batch's bars; missing symbols repeat their last close/high/low so series stay aligned. */
function record(state: BarsState, batch: Batch): void {
  const bySym = new Map<string, { c: number; h: number; l: number }>();
  for (const b of batch.bars) {
    const s = state.symbols.get(b.symbol);
    if (s === undefined) continue;
    const sc = 10 ** s.price_scale;
    bySym.set(b.symbol, { c: Number(b.c) / sc, h: Number(b.h) / sc, l: Number(b.l) / sc });
  }
  for (const [sym, hist] of hists) {
    const bar = bySym.get(sym);
    if (bar !== undefined) {
      hist.c.push(bar.c);
      hist.h.push(bar.h);
      hist.l.push(bar.l);
    } else if (hist.c.length > 0) {
      const last = hist.c.length - 1;
      hist.c.push(hist.c[last]!);
      hist.h.push(hist.h[last]!);
      hist.l.push(hist.l[last]!);
    }
  }
}

function sma(vals: number[], period: number, end: number): number | null {
  if (end < period) return null;
  let s = 0;
  for (let i = end - period; i < end; i++) s += vals[i]!;
  return s / period;
}

function ema(vals: number[], period: number): number | null {
  const seed = sma(vals, period, vals.length);
  if (seed === null) return null;
  const k = 2 / (period + 1);
  let e = seed;
  for (let i = vals.length - period + 1; i < vals.length; i++) e = vals[i]! * k + e * (1 - k);
  return e;
}

function stdev(vals: number[]): number {
  if (vals.length === 0) return 0;
  let m = 0;
  for (const v of vals) m += v;
  m /= vals.length;
  let sq = 0;
  for (const v of vals) sq += (v - m) * (v - m);
  return Math.sqrt(sq / vals.length);
}

/** One-bar log returns over the last `count` bars (requires count+1 closes). */
function logRets(c: number[], count: number): number[] {
  const out: number[] = [];
  const n = c.length;
  for (let i = n - count; i < n; i++) {
    if (i < 1) continue;
    const a = c[i - 1]!;
    const b = c[i]!;
    if (a > 0 && b > 0) out.push(Math.log(b / a));
  }
  return out;
}

/** ATR14 from h/l/prevClose (true range), fallback close-to-close moves. */
function atr14(hist: Hist): number {
  const c = hist.c;
  const n = c.length;
  if (n < 2) return 0;
  const trs: number[] = [];
  for (let i = Math.max(1, n - 14); i < n; i++) {
    const pc = c[i - 1]!;
    const tr = Math.max(hist.h[i]! - hist.l[i]!, Math.abs(hist.h[i]! - pc), Math.abs(hist.l[i]! - pc));
    trs.push(tr > 0 ? tr : Math.abs(c[i]! - pc));
  }
  let s = 0;
  for (const t of trs) s += t;
  return s / trs.length;
}

/** Score for a symbol with enough history; null otherwise. */
function signal(hist: Hist): Signal | null {
  const c = hist.c;
  const n = c.length;
  if (n < MIN_BARS) return null;
  const close = c[n - 1]!;
  const e12 = ema(c, 12);
  if (e12 === null) return null;

  // prior 18-bar channel excludes the current bar
  let priorHigh = -Infinity;
  let low18 = Infinity;
  let high18 = -Infinity;
  for (let i = n - 19; i < n - 1; i++) {
    if (hist.h[i]! > priorHigh) priorHigh = hist.h[i]!;
    if (hist.l[i]! < low18) low18 = hist.l[i]!;
    if (hist.h[i]! > high18) high18 = hist.h[i]!;
  }
  if (!Number.isFinite(priorHigh)) return null;

  const atr = atr14(hist);
  const strength = (close - priorHigh) / (atr + EPS);
  const range = high18 - low18;
  const location = range > EPS ? (close - low18) / range : 0.5;

  const r6arr = logRets(c, 6);
  let ret6 = 0;
  for (const r of r6arr) ret6 += r;
  const r3arr = logRets(c, 3);
  let ret3 = 0;
  for (const r of r3arr) ret3 += r;

  const vol6 = Math.max(stdev(logRets(c, 12)), 0.002);
  const vol12 = Math.max(stdev(logRets(c, 12)), 0.004);

  const candidate = strength > -0.15 && close > e12 && ret6 > 0;
  const score = strength * 1.4 + location + (2.2 * ret6) / vol6;
  return { score, strength, location, ema12: e12, ret3, ret6, vol6, vol12, candidate };
}

function frac(x: number): number {
  return Math.floor(x + 1e-9); // deterministic raw-unit floor
}

/** Apply impact cap and min notional; returns 0n when the buy should be skipped. */
function sizeBuy(state: BarsState, symbol: string, notional: bigint, minNotional: bigint): bigint {
  let amt = notional;
  for (let i = 0; i < 4 && amt > 0n; i++) {
    const imp = state.impactBps(symbol, amt);
    if (imp === null) return 0n;
    if (imp <= MAX_IMPACT_BPS) break;
    amt = (amt * MAX_IMPACT_BPS * 97n) / (imp * 100n);
  }
  if (amt <= 0n) return 0n;
  const imp = state.impactBps(symbol, amt);
  if (imp === null || imp > MAX_IMPACT_BPS) return 0n;
  if (amt < minNotional) return 0n;
  return amt;
}

await runBars({
  onHello(state: BarsState): void {
    ensureHist(state);
    pending = [];
    pendingAge = 0;
    tradableBars = 0;
    lastRebalanceBar = -999;
    entryPeak.clear();
  },

  onBatch(state: BarsState, batch: Batch): Order[] {
    ensureHist(state);
    record(state, batch);

    // Track peak close since buy for trailing stops; drop names now flat.
    for (const [sym, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const px = Number(state.close(sym) ?? 0n) / 10 ** (state.symbols.get(sym)?.price_scale ?? 0);
      if (px <= 0) continue;
      const prev = entryPeak.get(sym);
      entryPeak.set(sym, prev === undefined ? px : Math.max(prev, px));
    }
    for (const sym of [...entryPeak.keys()]) {
      const pos = state.positions.get(sym);
      if (pos === undefined || pos.qty <= 0n) entryPeak.delete(sym);
    }

    // Warm-up: history only, never orders.
    if (state.warmingUp) {
      pending = [];
      return [];
    }

    // Expire stale pending buys (only survive the batch right after the sells that deferred them).
    if (pending.length > 0) {
      pendingAge++;
      if (pendingAge > PENDING_MAX_AGE) pending = [];
    }

    // Signals for everything with history, ranked deterministically.
    const sigs = new Map<string, Signal>();
    for (const [sym, hist] of hists) {
      const sg = signal(hist);
      if (sg !== null && Number.isFinite(sg.score)) sigs.set(sym, sg); // skip poisoned signals (zero close -> NaN score)
    }
    const priceScale = (sym: string): number => state.symbols.get(sym)?.price_scale ?? 0;
    const closeOf = (sym: string): number | null => {
      const raw = state.close(sym);
      if (raw === null) return null;
      return Number(raw) / 10 ** priceScale(sym);
    };

    // Defensive tilt: halve budget if SOL below EMA24; *0.6 more if WETH also below its EMA24.
    const trendBelow = (sym: string): boolean => {
      const hist = hists.get(sym);
      if (hist === undefined || hist.c.length < 24) return false;
      const px = hist.c[hist.c.length - 1]!;
      const e24 = ema(hist.c, 24);
      return e24 !== null && px < e24;
    };
    const solWeak = trendBelow('SOL');
    const wethWeak = trendBelow('WETH');
    let tilt = 1;
    if (solWeak) tilt *= 0.5;
    if (solWeak && wethWeak) tilt *= 0.6;

    const ranked = [...sigs.entries()].sort((a, b) => {
      if (b[1].score !== a[1].score) return b[1].score - a[1].score;
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
    const rankOf = new Map<string, number>();
    ranked.forEach(([sym], i) => rankOf.set(sym, i + 1)); // 1-based rank

    tradableBars++;
    const isRebalance = tradableBars === 1 || tradableBars - lastRebalanceBar >= REBALANCE_EVERY;

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const maxOpen = state.hello.caps.max_open_positions;
    const maxWeightBps = BigInt(state.hello.caps.max_weight_bps);
    const held = [...state.positions.entries()].filter(([, p]) => p.qty > 0n).map(([s]) => s);

    const sells: Order[] = [];
    const soldNow = new Set<string>();
    let emergency = false;

    // Emergency exits every bar: trailing stop off peak, or EMA12 breakdown with 3-bar weakness.
    for (const sym of held) {
      const pos = state.positions.get(sym)!;
      const px = closeOf(sym);
      const peak = entryPeak.get(sym);
      const hist = hists.get(sym);
      const sg = sigs.get(sym);
      if (px === null || peak === undefined || hist === undefined) continue;
      const trailHit = px < peak * TRAIL;
      const emaHit = sg !== undefined && px < sg.ema12 * EMA_BREAK && sg.ret3 < MIN_RET3_EXIT;
      if (trailHit || emaHit) {
        sells.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: EXIT_SLIP });
        soldNow.add(sym);
        emergency = true;
      }
    }

    // Desired targets on rebalance bars (or kept from previous rebalance).
    let desired: { symbol: string; weight: number }[] = pending.length > 0 ? pending : [];

    if (isRebalance) {
      lastRebalanceBar = tradableBars;
      const targets: string[] = [];
      // Hysteresis: held stays if still top-4 score and location > 0.45.
      for (const sym of held) {
        if (soldNow.has(sym)) continue;
        const sg = sigs.get(sym);
        const rank = rankOf.get(sym);
        if (sg !== undefined && rank !== undefined && rank <= HYST_RANK && sg.location > 0.45) targets.push(sym);
      }
      // New candidates by score, up to TOP_N.
      let added = 0;
      for (const [sym, sg] of ranked) {
        if (!sg.candidate) continue;
        if (targets.includes(sym)) continue;
        if (added >= TOP_N) break;
        targets.push(sym);
        added++;
      }

      // Rebalance exits: held names no longer targeted.
      for (const sym of held) {
        if (soldNow.has(sym)) continue;
        if (targets.includes(sym)) continue;
        const pos = state.positions.get(sym)!;
        sells.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SELL_SLIP });
        soldNow.add(sym);
      }

      // Inverse-vol weights across targets, normalised to 1.
      let wsum = 0;
      const raw: { symbol: string; w: number }[] = [];
      for (const sym of targets) {
        const sg = sigs.get(sym);
        const inv = sg !== undefined ? 1 / sg.vol12 : 0;
        if (!(inv > 0) || !Number.isFinite(inv)) continue;
        raw.push({ symbol: sym, w: inv });
        wsum += inv;
      }
      desired = wsum > 0 ? raw.map((r) => ({ symbol: r.symbol, weight: r.w / wsum })) : [];
    }

    // Two-phase: if anything sells this reply, buys wait for next batch.
    if (sells.length > 0) {
      sells.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
      const out = sells.slice(0, maxOrders);
      const soldSet = new Set(out.map((o) => o.symbol));
      // Defer the still-wanted buys; never buy a symbol sold in this same reply.
      pending = desired.filter((t) => !soldSet.has(t.symbol));
      pendingAge = 0; // fresh, lives for the next batch
      return out;
    }

    // No sells: emit buys now for desired targets not already held.
    if (!isRebalance && pending.length === 0) return [];
    const plan = desired;
    pending = [];
    if (plan.length === 0) return [];

    // Budget: 50% equity for 2+ targets, 32% for 1, 0 if none; defensive tilt scales it.
    const baseFrac = plan.length >= 2 ? 0.5 : 0.32;
    const budget = BigInt(frac(Number(state.equity) * baseFrac * tilt));

    let cashLeft = state.cash;
    let openNow = held.length;
    const buys: { symbol: string; amount: bigint }[] = [];
    for (const t of plan) {
      if (buys.length + openNow >= maxOpen) break;
      if (state.positions.get(t.symbol)?.qty !== undefined && (state.positions.get(t.symbol)?.qty ?? 0n) > 0n) continue; // already held; no add
      const px = closeOf(t.symbol);
      const sg = sigs.get(t.symbol);
      if (px === null || sg === undefined) continue;
      let notional = BigInt(frac(Number(budget) * t.weight));
      // Per-symbol cap: weightRoom and caps.max_weight_bps.
      const room = state.weightRoom(t.symbol);
      const absCap = (maxWeightBps * state.equity) / 10000n;
      const cap = room < absCap ? room : absCap;
      if (notional > cap) notional = cap;
      if (cashLeft <= 0n) break; // never let a buy overdraw: clamp to cash remaining in this reply
      if (notional > cashLeft) notional = cashLeft;
      if (notional <= 0n) continue;
      notional = sizeBuy(state, t.symbol, notional, minNotional);
      if (notional <= 0n) continue;
      buys.push({ symbol: t.symbol, amount: notional });
      cashLeft -= notional;
      openNow++;
    }

    buys.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
    const out: Order[] = buys.slice(0, Math.max(0, maxOrders)).map((b) => ({
      side: 'buy',
      symbol: b.symbol,
      notional_quote_units: b.amount,
      max_slippage_bps: BUY_SLIP,
    }));
    void emergency;
    return out;
  },
});
