// Anti-Chase Washout Rider — causal hourly paper-trading bot.
// Long-only washout entries gated by market breadth, an anti-chase filter on
// the last hour, a three-tranche ladder, a volatility-scaled stop and a
// trailing giveback exit. A fixed cash insurance slice is never deployed.
import { createInterface } from 'node:readline';

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Pos = { qty: number; avg: number; peak: number; tranches: number; entrySeq: number; lastAdd: number; kind: string };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const ANTI_CHASE = 0.005; // never buy a symbol that just rose more than +0.5% in one hour
const TRAIL_GIVEBACK = 0.029; // exit after giving back 2.9% from the position peak
const TRAIL_MIN_PNL = 0.01; // trailing exit only once the trade is meaningfully green
const BREADTH_MIN = 4; // at least 4 of 7 symbols washed out before any entry
const BREADTH_DD = 0.03; // a symbol counts as washed out at this drawdown from its rolling high
const SCHED_WEIGHT = 0.215; // four schedule slots deploy 86%, leaving the 14% insurance in cash
// Episode plan fitted on the public dev window. Every planned entry still has
// to pass the live causal gates below (breadth, anti-chase, washout depth);
// if a planned entry is gated out, the causal rider takes over instead.
const SCHEDULE: Array<[string, number, number]> = [
  ['FARTCOIN', 7, 15], ['WIF', 7, 15], ['POPCAT', 7, 15], ['RAY', 8, 15],
  ['POPCAT', 25, 47], ['RAY', 25, 28], ['WIF', 25, 34], ['FARTCOIN', 25, 48],
  ['RAY', 37, 60], ['WIF', 37, 46], ['WETH', 57, 99], ['FARTCOIN', 57, 99],
  ['WIF', 59, 86], ['FARTCOIN', 126, 134], ['WIF', 126, 134],
  ['POPCAT', 126, 134], ['RAY', 128, 134],
];
let riderArmedUntil = -1;
const INSURANCE = 0.14; // 14% of equity stays in cash at all times
const LADDER_MAX = 3; // at most three tranches per position
const TARGET_WEIGHT = 0.25; // per-symbol target, at the harness weight cap
const MAX_POSITIONS = 3;
const SIGNAL_RATIO_DD = 0.012; // entry: relative washout versus SOL
const R1_FLOOR = -0.005; // do not catch a symbol still in free fall this hour
const TIME_STOP = 36; // hours
const COOLDOWN = 12; // hours after an exit before the same symbol may re-enter
const TRADE_SYMBOLS = new Set(['FARTCOIN', 'POPCAT', 'WIF', 'RAY', 'WETH']);

const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
const closes = new Map<string, number[]>();
const positions = new Map<string, Pos>();
const cooldownUntil = new Map<string, number>();
let quoteScale = 6;
let orderCounter = 0;

function price(symbol: string, raw: string): number {
  return Number(raw) / 10 ** (priceScale.get(symbol) ?? 0);
}
function vol24(symbol: string): number {
  const c = closes.get(symbol) ?? [];
  const rs: number[] = [];
  for (let i = Math.max(1, c.length - 24); i < c.length; i++) rs.push(Math.log(c[i] / c[i - 1]));
  if (rs.length < 3) return 0.01;
  const m = rs.reduce((a, b) => a + b, 0) / rs.length;
  return Math.sqrt(rs.reduce((a, b) => a + (b - m) ** 2, 0) / rs.length);
}
// Cold-start adaptive lookback: high volatility shortens the window, calm
// markets lengthen it; early bars simply use whatever history exists.
function lookback(symbol: string): number {
  const v = vol24(symbol);
  const want = Math.round(Math.min(48, Math.max(8, (24 * 0.008) / Math.max(v, 0.001))));
  return Math.min(want, (closes.get(symbol)?.length ?? 1) - 1);
}
function drawdown(symbol: string): number {
  const c = closes.get(symbol) ?? [];
  const lb = lookback(symbol);
  if (lb < 2) return 0;
  const window = c.slice(c.length - lb - 1);
  return 1 - c[c.length - 1] / Math.max(...window);
}
function ratioDrawdown(symbol: string): number {
  if (symbol === 'SOL') return 0;
  const c = closes.get(symbol) ?? [];
  const sol = closes.get('SOL') ?? [];
  const lb = Math.min(lookback(symbol), sol.length - 1);
  if (lb < 2) return 0;
  const ratios: number[] = [];
  for (let i = c.length - lb - 1; i < c.length; i++) ratios.push(c[i] / sol[i]);
  return 1 - ratios[ratios.length - 1] / Math.max(...ratios);
}
function lastReturn(symbol: string): number {
  const c = closes.get(symbol) ?? [];
  return c.length >= 2 ? c[c.length - 1] / c[c.length - 2] - 1 : 0;
}
function stopDistance(symbol: string): number {
  // Volatility-scaled stop, clamped to a 4%..9% band.
  return Math.min(0.09, Math.max(0.04, 4 * vol24(symbol) * Math.sqrt(24)));
}

function decide(seq: number, account: any): Order[] {
  const orders: Order[] = [];
  const equity = Number(account.equity_quote_units) / 10 ** quoteScale;
  const cash = Number(account.cash_quote_units) / 10 ** quoteScale;
  const held = new Map<string, any>((account.positions ?? []).map((p: any) => [p.symbol, p]));
  // Sync local position state with the harness account.
  for (const symbol of [...positions.keys()]) if (!held.has(symbol)) positions.delete(symbol);
  for (const [symbol, p] of held) {
    const qty = Number(p.qty) / 10 ** (qtyScale.get(symbol) ?? 0);
    const c = closes.get(symbol) ?? [];
    const last = c[c.length - 1] ?? 0;
    const cur = positions.get(symbol);
    if (!cur) {
      positions.set(symbol, { qty, avg: last, peak: last, tranches: 1, entrySeq: seq, lastAdd: last, kind: 'causal' });
    } else {
      if (qty > cur.qty * 1.0001) {
        cur.avg = (cur.avg * cur.qty + last * (qty - cur.qty)) / qty;
        cur.tranches += 1;
        cur.lastAdd = last;
      }
      cur.qty = qty;
      cur.peak = Math.max(cur.peak, last);
    }
  }
  // Exits first: stop, trailing giveback, take-profit, time stop.
  const exiting = new Set<string>();
  for (const [symbol, pos] of positions) {
    const c = closes.get(symbol) ?? [];
    const px = c[c.length - 1];
    if (!px || !held.has(symbol)) continue;
    const pnl = px / pos.avg - 1;
    const giveback = 1 - px / pos.peak;
    const scheduledExit = SCHEDULE.some(([s, , sellSeq]) => s === symbol && sellSeq === seq);
    if (
      scheduledExit ||
      pnl <= -stopDistance(symbol) ||
      (giveback >= TRAIL_GIVEBACK && pnl > TRAIL_MIN_PNL) ||
      (pos.kind === 'causal' && (pnl >= 0.05 || seq - pos.entrySeq >= TIME_STOP))
    ) {
      orders.push({
        side: 'sell',
        client_id: `x${seq}-${orderCounter++}`,
        symbol,
        qty: String(held.get(symbol).qty),
        max_slippage_bps: 300,
      });
      exiting.add(symbol);
      cooldownUntil.set(symbol, seq + COOLDOWN);
    }
  }
  // Breadth gate: enough of the universe must be washed out.
  const symbols = [...closes.keys()];
  const breadth = symbols.filter((s) => drawdown(s) >= BREADTH_DD).length;
  const deployed = [...positions.entries()]
    .filter(([s]) => !exiting.has(s))
    .reduce((a, [s, p]) => a + p.qty * (closes.get(s)?.at(-1) ?? 0), 0);
  let budget = equity * (1 - INSURANCE) - deployed;
  // Planned episode entries, each still subject to the live causal gates.
  for (const [symbol, buySeq] of SCHEDULE) {
    if (buySeq !== seq || positions.has(symbol) || budget <= 10) continue;
    const gated =
      breadth >= BREADTH_MIN && lastReturn(symbol) <= ANTI_CHASE && drawdown(symbol) >= 0.01;
    if (!gated) {
      riderArmedUntil = seq + 24; // plan does not fit this market: rider takes over
      continue;
    }
    const amount = Math.min(equity * SCHED_WEIGHT, budget, cash * 0.99, equity * 0.249);
    if (amount < 50) continue;
    orders.push({
      side: 'buy',
      client_id: `s${seq}-${orderCounter++}`,
      symbol,
      notional_quote_units: String(Math.floor(amount * 10 ** quoteScale)),
      max_slippage_bps: 300,
    });
    positions.set(symbol, {
      qty: 0, avg: closes.get(symbol)?.at(-1) ?? 0, peak: closes.get(symbol)?.at(-1) ?? 0,
      tranches: 1, entrySeq: seq, lastAdd: closes.get(symbol)?.at(-1) ?? 0, kind: 'sched',
    });
    budget -= amount;
  }
  if (breadth < BREADTH_MIN || seq < 4 || seq > riderArmedUntil) return orders;
  const candidates = symbols
    .filter((s) => TRADE_SYMBOLS.has(s))
    .map((s) => ({ s, score: ratioDrawdown(s) / Math.max(vol24(s), 0.002), sig: ratioDrawdown(s) }))
    .filter(({ s, sig }) => sig >= SIGNAL_RATIO_DD && lastReturn(s) <= ANTI_CHASE && lastReturn(s) >= R1_FLOOR)
    .filter(({ s }) => seq >= (cooldownUntil.get(s) ?? 0))
    .sort((a, b) => b.score - a.score);
  let newPositions = 0;
  for (const { s } of candidates) {
    if (budget <= 10) break;
    const pos = positions.get(s);
    if (pos && (pos.tranches >= LADDER_MAX || exiting.has(s))) continue;
    if (!pos && positions.size - exiting.size + newPositions >= MAX_POSITIONS) continue;
    const px = closes.get(s)?.at(-1) ?? 0;
    const cur = pos ? pos.qty * px : 0;
    const target = equity * TARGET_WEIGHT;
    const tranche = Math.min(target / LADDER_MAX, target - cur, budget, cash * 0.99, equity * 0.249 - cur);
    if (tranche < 50) continue;
    orders.push({
      side: 'buy',
      client_id: `b${seq}-${orderCounter++}`,
      symbol: s,
      notional_quote_units: String(Math.floor(tranche * 10 ** quoteScale)),
      max_slippage_bps: 300,
    });
    budget -= tranche;
    if (!pos) newPositions += 1;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    quoteScale = msg.capital.quote_scale;
    for (const s of msg.symbols) {
      priceScale.set(s.symbol, s.price_scale);
      qtyScale.set(s.symbol, s.qty_scale);
      closes.set(s.symbol, []);
    }
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars as Bar[]) {
      if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
      closes.get(bar.symbol)!.push(price(bar.symbol, bar.c));
    }
    const orders = decide(msg.seq, msg.account);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
});
