// Polar Night rotation: cross-sectional momentum with a breadth brake and cash defence.
// Protocol agent-fun/bars-replay/v1: read hello, then each batch of hourly bar data,
// reply with orders for that batch seq. Deterministic: no clock, randomness or network.
import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Pos = { symbol: string; qty: string; cost_quote_units: string };

const REBALANCE_EVERY = 12;
const TOP_N = 3;
const MAX_WEIGHT = 0.25;
const NO_TRADE_BAND = 0.05;
const STOP_LOSS = -0.12;
const MAX_SLIPPAGE_BPS = 500;

let symbols: Sym[] = [];
let warmup = 0;
let quoteScale = 6;
let minNotional = 1000000n;
let orderSeq = 0;
const closes = new Map<string, number[]>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let pendingTarget: Map<string, number> | null = null;
let deployed = false;
let heldSymbols = new Set<string>();
let ordersSent = 0;

function ret(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const then = hist[hist.length - 1 - bars];
  const now = hist[hist.length - 1];
  return then > 0 ? now / then - 1 : null;
}

function ema(hist: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = hist[0];
  for (let i = 1; i < hist.length; i++) e = hist[i] * k + e * (1 - k);
  return e;
}

function volatility(hist: number[]): number {
  const rs: number[] = [];
  for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
    if (hist[i - 1] > 0) rs.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rs.length < 3) return 0.02;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const varr = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rs.length;
  return Math.max(0.004, Math.sqrt(varr));
}

function scoreOf(symbol: string): number | null {
  const hist = closes.get(symbol) ?? [];
  if (hist.length < 3) return null;
  const r12 = ret(hist, Math.min(12, hist.length - 1)) ?? 0;
  const r24 = ret(hist, Math.min(24, hist.length - 1)) ?? r12;
  const r48 = ret(hist, Math.min(48, hist.length - 1)) ?? r24;
  const trend = hist[hist.length - 1] / ema(hist, Math.min(36, hist.length)) - 1;
  // Slower blended momentum: hourly meme noise whipsaws a fast signal and fees eat it,
  // so the ranking leans on half-day to two-day drift, lightly risk-adjusted.
  const raw = 0.30 * r12 + 0.40 * r24 + 0.30 * r48 + 0.40 * trend;
  return raw / (1 + 18 * volatility(hist));
}

function targetWeights(seq: number, equity: number): Map<string, number> {
  const scored: { symbol: string; score: number; r12: number }[] = [];
  for (const s of symbols) {
    if ((cooldownUntil.get(s.symbol) ?? -1) > seq) continue;
    const sc = scoreOf(s.symbol);
    if (sc === null) continue;
    const hist = closes.get(s.symbol) ?? [];
    scored.push({ symbol: s.symbol, score: sc, r12: ret(hist, Math.min(12, hist.length - 1)) ?? 0 });
  }
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const breadth = scored.filter((x) => x.r12 > 0).length;
  // Breadth brake: in a broad advance stay near fully invested; as breadth collapses,
  // step into cash, which is how this bot can beat buy-and-hold in a falling tape.
  let exposure = breadth >= 4 ? 0.96 : breadth === 3 ? 0.80 : breadth === 2 ? 0.55 : 0.30;
  const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  if (dd > 0.15) exposure *= 0.35;
  else if (dd > 0.10) exposure *= 0.6;
  else if (dd > 0.06) exposure *= 0.85;

  // Hysteresis: a held symbol ranked just outside the top picks stays, unless a
  // challenger beats it clearly — rotating on tiny score gaps only pays fees.
  const picks = scored.slice(0, TOP_N);
  for (const held of scored.slice(TOP_N, TOP_N + 2)) {
    if (!heldSymbols.has(held.symbol)) continue;
    let weakest = -1;
    for (let i = picks.length - 1; i >= 0; i--) {
      if (!heldSymbols.has(picks[i].symbol)) { weakest = i; break; }
    }
    if (weakest >= 0 && picks[weakest].score - held.score < 0.02) picks[weakest] = held;
  }
  const chosen = picks.filter((x, i) => i === 0 || x.score > 0);
  const weights = new Map<string, number>();
  if (chosen.length === 0) return weights;
  // Equal weights: score-proportional sizing concentrated into the noisiest names.
  for (const x of chosen) weights.set(x.symbol, Math.min(MAX_WEIGHT, exposure / chosen.length));
  return weights;
}

function decide(msg: any): any[] {
  const seq: number = msg.seq;
  for (const bar of msg.bars ?? []) {
    const meta = symbols.find((s) => s.symbol === bar.symbol);
    if (!meta) continue;
    const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
    if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
    closes.get(bar.symbol)!.push(price);
  }
  if (seq < warmup) return [];
  const cash = Number(BigInt(msg.account.cash_quote_units)) / 10 ** quoteScale;
  const equity = Number(BigInt(msg.account.equity_quote_units)) / 10 ** quoteScale;
  if (equity > peakEquity) peakEquity = equity;
  const positions = new Map<string, Pos>((msg.account.positions as Pos[]).map((p) => [p.symbol, p]));
  heldSymbols = new Set(positions.keys());
  const valueOf = (symbol: string): number => {
    const p = positions.get(symbol);
    const hist = closes.get(symbol) ?? [];
    if (!p || hist.length === 0) return 0;
    const meta = symbols.find((s) => s.symbol === symbol)!;
    return (Number(BigInt(p.qty)) / 10 ** meta.qty_scale) * hist[hist.length - 1];
  };

  const orders: any[] = [];
  const pushSell = (symbol: string, fraction: number) => {
    const p = positions.get(symbol);
    if (!p || fraction <= 0) return;
    const qty = (BigInt(p.qty) * BigInt(Math.round(Math.min(1, fraction) * 10000))) / 10000n;
    if (qty <= 0n) return;
    orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  };

  // Hard per-position stop, checked every bar regardless of the rebalance clock.
  let stopped = false;
  for (const [symbol, p] of positions) {
    const cost = Number(BigInt(p.cost_quote_units)) / 10 ** quoteScale;
    if (cost > 0 && valueOf(symbol) / cost - 1 <= STOP_LOSS) {
      pushSell(symbol, 1);
      cooldownUntil.set(symbol, seq + 12);
      stopped = true;
    }
  }
  if (stopped) { pendingTarget = null; return orders; }

  // Trade-count guard: the guardrail needs at least 8 trades, so late in a quiet
  // window rebalance more often rather than finish under the minimum.
  const lateAndQuiet = seq - warmup >= 60 && ordersSent < 10;
  const isRebalance = !deployed || seq % REBALANCE_EVERY === 0 || (lateAndQuiet && seq % 6 === 0);
  let target: Map<string, number>;
  if (pendingTarget) { target = pendingTarget; pendingTarget = null; }
  else if (isRebalance) target = targetWeights(seq, equity);
  else return [];

  // Sells first: proceeds never fund a buy in the same reply, so if we sold anything
  // material, defer the buys to the next batch with the cash actually in hand.
  let soldValue = 0;
  for (const symbol of positions.keys()) {
    const cur = valueOf(symbol);
    const want = (target.get(symbol) ?? 0) * equity;
    if (cur - want > NO_TRADE_BAND * equity) {
      pushSell(symbol, (cur - want) / cur);
      soldValue += cur - want;
    }
  }
  if (soldValue > 0.02 * equity) { pendingTarget = target; return orders; }

  let spendable = cash * 0.995;
  for (const [symbol, w] of [...target.entries()].sort((a, b) => b[1] - a[1])) {
    const want = w * equity;
    const cur = valueOf(symbol);
    const need = want - cur;
    if (need <= NO_TRADE_BAND * equity || spendable <= 0) continue;
    const notional = Math.min(need, spendable, MAX_WEIGHT * equity - cur);
    if (notional <= 0) continue;
    const units = BigInt(Math.floor(notional * 10 ** quoteScale));
    if (units < minNotional) continue;
    orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol, notional_quote_units: units.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    spendable -= notional;
  }
  if (orders.length > 0) deployed = true;
  ordersSent += orders.length;
  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    warmup = msg.warmup_bars ?? 0;
    quoteScale = msg.capital.quote_scale;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
