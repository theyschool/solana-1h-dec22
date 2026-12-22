// Z-score dip rotation bot for agent-fun/bars-replay/v1 (hourly Solana bars).
// Fresh implementation speaking the line protocol directly: hello/batch/done
// in on stdin, one reply per batch on stdout. Deterministic: no clock, no
// randomness, no environment reads.
//
// Idea: hourly crypto bars mean-revert after sharp dislocations but trend
// hard in between, so the bot only concentrates capital when a symbol is
// statistically stretched below its own recent mean (z-score of price vs a
// 20-bar SMA, confirmed by a 12-bar drawdown), scaling tranche size up as
// the dislocation deepens. It harvests the snap-back in halves, trails a
// winner, and hard-stops a dislocation that keeps dislocating. A small
// relative-strength probe keeps it from sitting idle in a calm tape.

import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const P = {
  smaWin: 20,
  ddWin: 12,
  zEntry: -1.15,       // stretched enough to start buying
  ddEntry: 0.032,      // or 3.2% below the 12-bar high
  tranche: [0.05, 0.08, 0.12], // fraction of equity, scaling into the dip
  addStep: 0.02,       // add only after a further 2% fall from last buy
  maxWeight: 0.235,    // stay under the 25% cap with headroom for drift
  maxInvested: 0.9,
  maxPositions: 4,
  tpHalf: 0.04,
  tpAll: 0.07,
  stop: -0.08,
  trailArm: 0.03,      // once +3%, trail 3% below the peak
  trailGap: 0.03,
  zExitHalf: 0.5,
  zExitAll: 1.2,
  maxHold: 54,         // bars; a stale dislocation gets cut
  cooldown: 3,         // bars before re-buying a symbol just sold
  slippageBps: 150,
};

let symbols: Sym[] = [];
let quoteScale = 6;
let warmup = 0;
const closes = new Map<string, number[]>();
const lastBuyPrice = new Map<string, number>();
const trancheCount = new Map<string, number>();
const entrySeq = new Map<string, number>();
const peakPnl = new Map<string, number>();
const lastSellSeq = new Map<string, number>();
const partialDone = new Set<string>(); // one half-harvest per position episode
let orderCount = 0;
let cid = 0;

const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const sd = (a: number[]) => {
  const m = mean(a);
  return Math.sqrt(mean(a.map((x) => (x - m) * (x - m))));
};

function stats(sym: string) {
  const h = closes.get(sym) ?? [];
  const price = h[h.length - 1];
  const win = h.slice(-P.smaWin);
  const m = mean(win);
  const s = sd(win);
  const z = s > 0 ? (price - m) / s : 0;
  const high = Math.max(...h.slice(-P.ddWin));
  const dd = high > 0 ? 1 - price / high : 0;
  const ret = (n: number) => (h.length > n ? price / h[h.length - 1 - n] - 1 : 0);
  return { price, z, dd, ret3: ret(3), ret12: ret(12), n: h.length };
}

function decide(msg: any): Order[] {
  const seq: number = msg.seq;
  const eff = seq - warmup;
  for (const b of msg.bars ?? []) {
    const meta = symbols.find((s) => s.symbol === b.symbol);
    if (!meta) continue;
    const px = Number(BigInt(b.c)) / 10 ** meta.price_scale;
    const h = closes.get(b.symbol) ?? [];
    h.push(px);
    if (h.length > 96) h.shift();
    closes.set(b.symbol, h);
  }
  if (eff < 0) return []; // warm-up: history only, orders would be rejected

  const q = 10 ** quoteScale;
  const cash = Number(BigInt(msg.account.cash_quote_units)) / q;
  const equity = Number(BigInt(msg.account.equity_quote_units)) / q;
  if (!(equity > 0)) return [];

  const pos = new Map<string, { qty: bigint; value: number; pnl: number }>();
  for (const p of msg.account.positions ?? []) {
    const meta = symbols.find((s) => s.symbol === p.symbol);
    if (!meta) continue;
    const { price } = stats(p.symbol);
    const value = (Number(BigInt(p.qty)) / 10 ** meta.qty_scale) * price;
    const cost = Number(BigInt(p.cost_quote_units)) / q;
    pos.set(p.symbol, { qty: BigInt(p.qty), value, pnl: cost > 0 ? value / cost - 1 : 0 });
    if (!entrySeq.has(p.symbol)) entrySeq.set(p.symbol, eff);
    peakPnl.set(p.symbol, Math.max(peakPnl.get(p.symbol) ?? -Infinity, pos.get(p.symbol)!.pnl));
  }
  for (const sym of [...entrySeq.keys()]) {
    if (!pos.has(sym)) {
      entrySeq.delete(sym);
      peakPnl.delete(sym);
      trancheCount.delete(sym);
      lastBuyPrice.delete(sym);
      partialDone.delete(sym);
    }
  }

  const orders: Order[] = [];
  const soldThisBar = new Set<string>();
  const sell = (sym: string, frac: number) => {
    const p = pos.get(sym);
    if (!p || p.qty <= 0n) return;
    const qty = frac >= 1 ? p.qty : (p.qty * BigInt(Math.round(frac * 1000))) / 1000n;
    if (qty <= 0n) return;
    orders.push({ side: 'sell', client_id: `b${cid++}`, symbol: sym, qty: qty.toString(), max_slippage_bps: P.slippageBps });
    soldThisBar.add(sym);
    lastSellSeq.set(sym, eff);
    orderCount++;
  };

  // ---- exits first: harvest snap-backs, cut broken dislocations ----
  for (const [sym, p] of pos) {
    const st = stats(sym);
    const age = eff - (entrySeq.get(sym) ?? eff);
    const peak = peakPnl.get(sym) ?? p.pnl;
    if (p.pnl <= P.stop) sell(sym, 1);
    else if (p.pnl >= P.tpAll || st.z >= P.zExitAll) sell(sym, 1);
    else if (peak >= P.trailArm && p.pnl <= peak - P.trailGap) sell(sym, 1);
    else if (age >= P.maxHold && p.pnl < 0.01) sell(sym, 1);
    else if (!partialDone.has(sym) && (p.pnl >= P.tpHalf || (st.z >= P.zExitHalf && p.pnl > 0.008))) {
      sell(sym, 0.5);
      partialDone.add(sym);
    }
  }

  // ---- entries: rank stretched symbols, scale in as they stretch ----
  const invested = [...pos.values()].reduce((s, p) => s + p.value, 0);
  let budget = Math.min(cash * 0.96, equity * P.maxInvested - invested);
  const buy = (sym: string, fracOfEquity: number) => {
    const held = pos.get(sym)?.value ?? 0;
    const room = equity * P.maxWeight - held;
    const usd = Math.min(equity * fracOfEquity, room, budget);
    if (usd < 25) return false; // well above the $1 minimum notional
    orders.push({
      side: 'buy', client_id: `b${cid++}`, symbol: sym,
      notional_quote_units: BigInt(Math.floor(usd * q)).toString(),
      max_slippage_bps: P.slippageBps,
    });
    budget -= usd;
    orderCount++;
    lastBuyPrice.set(sym, stats(sym).price);
    trancheCount.set(sym, (trancheCount.get(sym) ?? 0) + 1);
    if (!entrySeq.has(sym)) entrySeq.set(sym, eff);
    return true;
  };

  const candidates = symbols
    .map((s) => ({ sym: s.symbol, ...stats(s.symbol) }))
    .filter((c) => c.n >= 8 && !soldThisBar.has(c.sym))
    .filter((c) => eff - (lastSellSeq.get(c.sym) ?? -999) > P.cooldown)
    .filter((c) => c.z <= P.zEntry || c.dd >= P.ddEntry)
    // don't catch a bar that is still in free-fall; wait for the stretch
    .filter((c) => c.ret3 > -0.09)
    .sort((a, b) => a.z - b.z);

  let buys = 0;
  for (const c of candidates) {
    if (buys >= 3 || budget < 25) break;
    const held = pos.has(c.sym);
    if (!held && pos.size + buys >= P.maxPositions) continue;
    const t = trancheCount.get(c.sym) ?? 0;
    if (held) {
      const last = lastBuyPrice.get(c.sym) ?? c.price;
      if (c.price > last * (1 - P.addStep)) continue; // scale only into deeper dips
      if (t >= P.tranche.length) continue;
    }
    const frac = P.tranche[Math.min(t, P.tranche.length - 1)];
    if (buy(c.sym, frac)) buys++;
  }

  // ---- idle breaker: small relative-strength probes, never fully parked ----
  const investedFrac = invested / equity;
  if (buys === 0 && eff >= 2 && investedFrac < 0.35 && budget > 50) {
    const ranked = symbols
      .map((s) => ({ sym: s.symbol, ...stats(s.symbol) }))
      .filter((c) => c.n >= 4 && !pos.has(c.sym) && !soldThisBar.has(c.sym))
      .filter((c) => c.ret12 > -0.1)
      .sort((a, b) => b.ret12 - a.ret12);
    // probe early, then only re-probe every 18 bars if still underinvested
    if (eff === 2 || eff % 18 === 0) {
      for (const c of ranked.slice(0, 2)) buy(c.sym, 0.06);
    }
  }

  // ---- guardrail insurance: guarantee the 8-trade minimum late on ----
  if (eff >= 50 && orderCount < 8 && budget > 100) {
    for (const s of symbols.slice(0, 3)) {
      if (!pos.has(s.symbol) && !soldThisBar.has(s.symbol)) buy(s.symbol, 0.03);
    }
  }
  if (eff >= 62 && orderCount < 10) {
    for (const sym of [...pos.keys()].slice(0, 3)) {
      if (!soldThisBar.has(sym)) sell(sym, 0.5);
    }
  }

  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    quoteScale = msg.capital.quote_scale;
    warmup = msg.warmup_bars ?? 0;
  } else if (msg.type === 'batch') {
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
