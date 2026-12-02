// Six "seeds" -> one directional score per coin.
// All outputs are heuristics in [-1, 1] (volatility is a gate, not a direction).
// They are NOT calibrated probabilities.

export const SIGNAL_KEYS = ['momentum', 'flow', 'funding', 'oi', 'liq', 'vol'];
export const SIGNAL_LABELS = {
  momentum: 'MOMENTUM',
  flow: 'ORDER FLOW',
  funding: 'FUNDING',
  oi: 'OPEN INTEREST',
  liq: 'LIQ ZONES',
  vol: 'VOLATILITY',
};
export const WEIGHTS = { momentum: 0.30, flow: 0.25, funding: 0.10, oi: 0.15, liq: 0.20 };

const clamp = (x, a = -1, b = 1) => Math.max(a, Math.min(b, x));

export function ema(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}

export function aggregate(candles, n) {
  const out = [];
  for (const c of candles) {
    const bucket = Math.floor(c.t / (n * 60_000)) * n * 60_000;
    const last = out[out.length - 1];
    if (!last || last.t !== bucket) out.push({ t: bucket, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
    else { last.h = Math.max(last.h, c.h); last.l = Math.min(last.l, c.l); last.c = c.c; last.v += c.v; }
  }
  return out;
}

export function atr(candles, period = 14) {
  if (candles.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    trs.push(Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c)));
  }
  const s = trs.slice(-period);
  return s.reduce((a, b) => a + b, 0) / s.length;
}

export function momentumSignal(candles, atr5) {
  const closes = candles.map((c) => c.c);
  if (closes.length < 30 || !(atr5 > 0)) return { v: 0, note: 'warming up' };
  const e9 = ema(closes, 9), e21 = ema(closes, 21);
  const last = closes.length - 1;
  const spread = (e9[last] - e21[last]) / atr5;
  const roc = (closes[last] - closes[last - 5]) / atr5;
  const v = Math.tanh(spread * 0.9 + roc * 0.35);
  return { v, note: v > 0.25 ? 'trend up' : v < -0.25 ? 'trend down' : 'no trend' };
}

export function flowSignal(trades, book, mid) {
  let buy = 0, sell = 0;
  for (const t of trades.slice(-150)) {
    const n = t.px * t.sz;
    if (t.side === 'B') buy += n; else sell += n;
  }
  const tradeImb = buy + sell > 0 ? (buy - sell) / (buy + sell) : 0;
  let bookImb = 0;
  if (book && book.bids.length && book.asks.length && mid > 0) {
    // depth within 0.5% of mid
    const band = mid * 0.005;
    const bid = book.bids.filter(([p]) => p >= mid - band).reduce((a, [p, s]) => a + p * s, 0);
    const ask = book.asks.filter(([p]) => p <= mid + band).reduce((a, [p, s]) => a + p * s, 0);
    bookImb = bid + ask > 0 ? (bid - ask) / (bid + ask) : 0;
  }
  const v = clamp(0.6 * tradeImb + 0.4 * bookImb);
  return { v, note: tradeImb > 0.3 ? 'aggressive buyers' : tradeImb < -0.3 ? 'aggressive sellers' : 'balanced', tradeImb, bookImb };
}

export function fundingSignal(funding) {
  // Hyperliquid funding is hourly. Baseline is ~0.00125%/h.
  const base = 0.0000125;
  const v = -Math.tanh((funding - base) / 0.00005);
  return { v, note: funding > base * 4 ? 'longs crowded' : funding < -base * 2 ? 'shorts crowded' : 'neutral' };
}

export function oiSignal(oiHist, atrPct) {
  if (oiHist.length < 6) return { v: 0, note: 'warming up' };
  const now = oiHist[oiHist.length - 1];
  const ref = oiHist[Math.max(0, oiHist.length - 21)]; // ~5 min back
  if (!(ref.oi > 0) || !(ref.px > 0)) return { v: 0, note: 'n/a' };
  const dOi = (now.oi - ref.oi) / ref.oi;
  const dPx = (now.px - ref.px) / ref.px;
  const pxStrength = clamp(Math.abs(dPx) / Math.max(atrPct, 1e-4), 0, 1);
  let v;
  if (dOi > 0) v = Math.sign(dPx) * Math.tanh(dOi * 300) * pxStrength;
  else v = -0.4 * Math.sign(dPx) * Math.tanh(-dOi * 300) * pxStrength;
  return { v: clamp(v), note: dOi > 0.002 ? 'OI building' : dOi < -0.002 ? 'OI unwinding' : 'OI flat' };
}

export function liqSignal(candles) {
  // Proxy for liquidity pools: sweep of recent swing high/low then reclaim.
  if (candles.length < 40) return { v: 0, note: 'warming up' };
  const look = candles.slice(-63, -3);
  const recent = candles.slice(-3);
  const swingHigh = Math.max(...look.map((c) => c.h));
  const swingLow = Math.min(...look.map((c) => c.l));
  const last = candles[candles.length - 1];
  const rLow = Math.min(...recent.map((c) => c.l));
  const rHigh = Math.max(...recent.map((c) => c.h));
  if (rLow < swingLow && last.c > swingLow) return { v: 0.8, note: 'sweep of the low · reclaim' };
  if (rHigh > swingHigh && last.c < swingHigh) return { v: -0.8, note: 'sweep of the high · reject' };
  const range = swingHigh - swingLow;
  if (!(range > 0)) return { v: 0, note: 'flat' };
  const pos = (last.c - swingLow) / range;
  return { v: clamp((0.5 - pos) * 0.6), note: pos > 0.85 ? 'near highs' : pos < 0.15 ? 'near lows' : 'mid range' };
}

export function volSignal(atrPct, cfg) {
  const ok = atrPct >= cfg.MIN_ATR_PCT && atrPct <= cfg.MAX_ATR_PCT;
  return { v: 0, atrPct, ok, note: atrPct < cfg.MIN_ATR_PCT ? 'too quiet' : atrPct > cfg.MAX_ATR_PCT ? 'too wild' : 'tradable' };
}

export function computeSignals(st, cfg, weights = WEIGHTS) {
  const c5 = aggregate(st.candles, 5);
  const atr5 = atr(c5, 14);
  const atrPct = st.mid > 0 ? atr5 / st.mid : 0;
  const s = {
    momentum: momentumSignal(st.candles, atr5),
    flow: flowSignal(st.trades, st.book, st.mid),
    funding: fundingSignal(st.funding),
    oi: oiSignal(st.oiHist, atrPct),
    liq: liqSignal(st.candles),
    vol: volSignal(atrPct, cfg),
  };
  let score = 0;
  for (const k of Object.keys(WEIGHTS)) score += (weights[k] ?? 0) * s[k].v;
  score = clamp(score);
  const pUp = 1 / (1 + Math.exp(-3 * score));
  // warm-up: need book, a few OI samples (~90s) and enough candles before trading
  const ready = !!st.book && st.oiHist.length >= 6 && st.candles.length >= 40 && st.trades.length > 0;
  return { signals: s, score, pUp, atr5, atrPct, volOk: s.vol.ok, ready };
}
