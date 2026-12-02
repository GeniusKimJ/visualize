// Self-learning, champion / challenger style.
//
//  1. FeatureLog : every LEARN_SAMPLE_SEC, per coin, store the 5 directional signals;
//                  LEARN_HORIZON_MIN later attach the forward return  -> labelled sample.
//  2. train()    : logistic regression (P(up) from signals) on the last LEARN_WINDOW_DAYS,
//                  time-ordered 70/30 train/validation split. Coefficients -> bounded,
//                  step-capped weights = CHALLENGER (only if it beats the champion on validation).
//  3. Duel       : champion and challenger both trade VIRTUALLY with identical rules
//                  (same ATR stop / take-profit / time stop), net of fees.
//  4. promote    : LEARN=shadow -> recommended, a human promotes from the dashboard.
//                  LEARN=auto   -> promoted automatically once the duel criteria are met.
//  Champion history is kept so any promotion can be rolled back.
import fs from 'node:fs';
import path from 'node:path';
import { WEIGHTS } from './signals.js';

export const KEYS = ['momentum', 'flow', 'funding', 'oi', 'liq'];
const DAY = 86_400_000;

export function scoreWith(weights, sig) {
  let s = 0;
  for (const k of KEYS) s += (weights[k] || 0) * sig[k];
  return Math.max(-1, Math.min(1, s));
}

// ------------------------------------------------------------------ model
/** Logistic regression with intercept + L2, full-batch gradient descent. x: number[][], y: 0/1 */
export function fitLogistic(x, y, { iters = 600, lr = 0.5, l2 = 0.01 } = {}) {
  const d = x[0]?.length || 0;
  const w = new Array(d).fill(0);
  let b = 0;
  const n = x.length;
  if (!n) return { w, b };
  for (let it = 0; it < iters; it++) {
    const gw = new Array(d).fill(0);
    let gb = 0;
    for (let i = 0; i < n; i++) {
      let z = b;
      for (let j = 0; j < d; j++) z += w[j] * x[i][j];
      const p = 1 / (1 + Math.exp(-z));
      const e = p - y[i];
      gb += e;
      for (let j = 0; j < d; j++) gw[j] += e * x[i][j];
    }
    b -= (lr * gb) / n;
    for (let j = 0; j < d; j++) w[j] -= lr * (gw[j] / n + l2 * w[j]);
  }
  return { w, b };
}

/** Raw coefficients -> weights in [0, maxW], summing to 1, each moved at most maxStep from `prev`.
 *  Target = positive coefficients normalised (capped at maxW, excess redistributed);
 *  then we move from prev toward target by the largest fraction that keeps every |change| <= maxStep.
 *  Both prev and target sum to 1, so the blend does too. */
export function deriveWeights(coef, prev, { maxStep = 0.05, maxW = 0.5 } = {}) {
  const pos = coef.map((c) => Math.max(0, c));
  const tot = pos.reduce((a, b) => a + b, 0);
  const target = {};
  KEYS.forEach((k, i) => { target[k] = tot > 0 ? pos[i] / tot : prev[k]; });
  // water-fill: cap at maxW and hand the excess to the uncapped weights proportionally
  for (let r = 0; r < 10; r++) {
    const over = KEYS.filter((k) => target[k] > maxW);
    if (!over.length) break;
    let excess = 0;
    for (const k of over) { excess += target[k] - maxW; target[k] = maxW; }
    const room = KEYS.filter((k) => target[k] < maxW);
    const base = room.reduce((a, k) => a + target[k], 0);
    for (const k of room) target[k] += base > 0 ? (excess * target[k]) / base : excess / room.length;
  }
  const maxDelta = Math.max(...KEYS.map((k) => Math.abs(target[k] - prev[k])));
  const alpha = maxDelta > maxStep ? maxStep / maxDelta : 1;
  const next = {};
  for (const k of KEYS) next[k] = Math.round((prev[k] + alpha * (target[k] - prev[k])) * 1e4) / 1e4;
  return next;
}

/** Directional quality of a weight set on labelled samples. */
export function evaluate(weights, samples, minAbs = 0.15) {
  let n = 0, hit = 0, sum = 0;
  for (const s of samples) {
    const sc = scoreWith(weights, s.f);
    if (Math.abs(sc) < minAbs) continue;
    const signed = Math.sign(sc) * s.ret;
    n++; sum += signed; if (signed > 0) hit++;
  }
  return { n, hitRate: n ? hit / n : null, avgRetPct: n ? (sum / n) * 100 : null };
}

// ------------------------------------------------------------------ duel (virtual trades)
const emptyStats = () => ({ n: 0, wins: 0, sum: 0 });

class Duel {
  constructor(saved) {
    this.open = saved?.open ?? [];              // { who, coin, side, entry, sl, tp, openedAt }
    this.stats = saved?.stats ?? { champion: emptyStats(), challenger: emptyStats() };
    this.since = saved?.since ?? Date.now();
  }
  reset() { this.open = []; this.stats = { champion: emptyStats(), challenger: emptyStats() }; this.since = Date.now(); }
  serialize() { return { open: this.open, stats: this.stats, since: this.since }; }
  has(who, coin) { return this.open.some((o) => o.who === who && o.coin === coin); }
  add(t) { this.open.push(t); }
  update(midOf, now, cfg) {
    const fee = cfg.TAKER_FEE;
    const tStop = cfg.TIME_STOP_MIN * 60_000;
    this.open = this.open.filter((o) => {
      const mid = midOf(o.coin);
      if (!(mid > 0)) return true;
      const dir = o.side === 'long' ? 1 : -1;
      let exit = null;
      if (dir * (mid - o.sl) <= 0) exit = o.sl;
      else if (dir * (mid - o.tp) >= 0) exit = o.tp;
      else if (now - o.openedAt > tStop) exit = mid;
      if (exit == null) return true;
      const pct = (dir * (exit - o.entry) / o.entry - 2 * fee) * 100;
      const st = this.stats[o.who];
      st.n++; st.sum += pct; if (pct > 0) st.wins++;
      return false;
    });
  }
  summary() {
    const f = (s) => ({ n: s.n, winRate: s.n ? s.wins / s.n : null, avgPct: s.n ? s.sum / s.n : null, sumPct: s.sum });
    return { since: this.since, open: this.open.length, champion: f(this.stats.champion), challenger: f(this.stats.challenger) };
  }
}

// ------------------------------------------------------------------ learner
export class Learner {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.mode = cfg.LEARN; // off | shadow | auto
    this.file = path.join(cfg.ROOT, 'data', `${cfg.MODE}-learn.json`);
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* fresh */ }
    this.champion = saved?.champion ?? { ...WEIGHTS };
    this.challenger = saved?.challenger ?? null;
    this.history = saved?.history ?? [{ t: Date.now(), weights: { ...this.champion }, note: 'initial (hand-set) weights' }];
    this.samples = saved?.samples ?? [];   // resolved: { t, coin, f, ret }
    this.pending = saved?.pending ?? [];   // { t, coin, f, px }
    this.lastSample = {};
    this.lastTrain = saved?.lastTrain ?? null;
    this.lastTrainResult = saved?.lastTrainResult ?? null;
    this.recommended = saved?.recommended ?? false;
    this.duel = new Duel(saved?.duel);
    this.dirty = false;
    this.lastSave = 0;
  }

  get enabled() { return this.mode !== 'off'; }

  save(force = false) {
    if (!this.enabled) return;
    if (!force && (!this.dirty || Date.now() - this.lastSave < 5 * 60_000)) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({
        champion: this.champion, challenger: this.challenger, history: this.history.slice(-50),
        samples: this.samples, pending: this.pending, lastTrain: this.lastTrain,
        lastTrainResult: this.lastTrainResult, recommended: this.recommended, duel: this.duel.serialize(),
      }));
      this.dirty = false;
      this.lastSave = Date.now();
    } catch (e) { console.error('[learn] save failed', e.message); }
  }

  /** Called every engine tick with fresh analyses. */
  onTick(market, analysis, now = Date.now()) {
    if (!this.enabled) return;
    const cfg = this.cfg;
    const midOf = (c) => market.state[c]?.mid;

    // 1. sample features
    for (const coin of market.coins) {
      const a = analysis[coin];
      if (!a?.ready) continue;
      if ((this.lastSample[coin] || 0) + cfg.LEARN_SAMPLE_SEC * 1000 > now) continue;
      this.lastSample[coin] = now;
      const f = {};
      for (const k of KEYS) f[k] = Math.round(a.signals[k].v * 1e4) / 1e4;
      this.pending.push({ t: now, coin, f, px: midOf(coin) });
    }
    // 2. resolve forward returns
    const h = cfg.LEARN_HORIZON_MIN * 60_000;
    this.pending = this.pending.filter((p) => {
      if (now - p.t < h) return true;
      const px = midOf(p.coin);
      if (px > 0 && p.px > 0) { this.samples.push({ t: p.t, coin: p.coin, f: p.f, ret: px / p.px - 1 }); this.dirty = true; }
      return false;
    });
    const cutoff = now - cfg.LEARN_WINDOW_DAYS * DAY;
    if (this.samples.length && this.samples[0].t < cutoff) this.samples = this.samples.filter((s) => s.t >= cutoff);

    // 3. duel: virtual entries for champion and challenger with identical rules
    this.duel.update(midOf, now, cfg);
    for (const coin of market.coins) {
      const a = analysis[coin];
      if (!a?.ready || !a.volOk) continue;
      const mid = midOf(coin);
      for (const who of ['champion', 'challenger']) {
        const w = who === 'champion' ? this.champion : this.challenger;
        if (!w || this.duel.has(who, coin)) continue;
        const sc = scoreWith(w, Object.fromEntries(KEYS.map((k) => [k, a.signals[k].v])));
        if (Math.abs(sc) < cfg.ENTRY_THRESHOLD) continue;
        const dir = sc > 0 ? 1 : -1;
        const stopDist = Math.max(a.atr5 * cfg.SL_ATR, mid * cfg.MIN_STOP_PCT);
        const tpDist = Math.max(a.atr5 * cfg.TP_ATR, stopDist * 1.5);
        this.duel.add({ who, coin, side: dir > 0 ? 'long' : 'short', entry: mid, sl: mid - dir * stopDist, tp: mid + dir * tpDist, openedAt: now });
      }
    }

    // 4. scheduled training
    if (!this.lastTrain || now - this.lastTrain > cfg.LEARN_EVERY_H * 3_600_000) {
      if (this.samples.length >= cfg.LEARN_MIN_SAMPLES) this.train('scheduled');
    }

    // 5. promotion check
    this.checkPromotion();
    this.save();
  }

  train(reason = 'manual') {
    const cfg = this.cfg;
    this.lastTrain = Date.now();
    this.dirty = true;
    const data = this.samples.filter((s) => Math.abs(s.ret) >= 0.0002); // drop flat noise
    if (data.length < cfg.LEARN_MIN_SAMPLES) {
      this.lastTrainResult = { t: this.lastTrain, reason, ok: false, note: `not enough samples (${data.length}/${cfg.LEARN_MIN_SAMPLES})` };
      this.log('LEARN', '-', this.lastTrainResult.note);
      return this.lastTrainResult;
    }
    const split = Math.floor(data.length * 0.7);
    const train = data.slice(0, split), valid = data.slice(split);
    const x = train.map((s) => KEYS.map((k) => s.f[k]));
    const y = train.map((s) => (s.ret > 0 ? 1 : 0));
    const { w: coef, b } = fitLogistic(x, y);
    const base = this.challenger || this.champion;
    const cand = deriveWeights(coef, base, { maxStep: cfg.LEARN_MAX_STEP, maxW: cfg.LEARN_MAX_WEIGHT });
    const evC = evaluate(this.champion, valid), evN = evaluate(cand, valid);
    const better = evN.avgRetPct != null && (evC.avgRetPct == null || evN.avgRetPct > evC.avgRetPct) && evN.n >= 30;
    this.lastTrainResult = {
      t: this.lastTrain, reason, ok: true, samples: data.length, train: train.length, valid: valid.length,
      coef: Object.fromEntries(KEYS.map((k, i) => [k, Math.round(coef[i] * 1000) / 1000])), intercept: Math.round(b * 1000) / 1000,
      candidate: cand, validChampion: evC, validCandidate: evN, adopted: better,
    };
    if (better) {
      this.challenger = cand;
      this.recommended = false;
      this.duel.reset();
      this.log('LEARN', '-', `new challenger ${fmtW(cand)} · valid avg ${pct(evN.avgRetPct)} vs champion ${pct(evC.avgRetPct)} (n=${evN.n}/${evC.n})`);
    } else {
      this.log('LEARN', '-', `trained on ${data.length} samples — no improvement on validation (cand ${pct(evN.avgRetPct)} vs champ ${pct(evC.avgRetPct)}), challenger kept`);
    }
    this.save(true);
    return this.lastTrainResult;
  }

  checkPromotion() {
    if (!this.challenger) return;
    const s = this.duel.summary();
    const c = s.challenger, k = s.champion;
    const ready = c.n >= this.cfg.LEARN_MIN_TRADES && k.n >= Math.min(10, this.cfg.LEARN_MIN_TRADES)
      && c.avgPct != null && (k.avgPct == null || c.avgPct > k.avgPct + 0.02) && c.sumPct > 0;
    if (!ready) { this.recommended = false; return; }
    if (this.mode === 'auto') this.promote('auto: challenger won the duel');
    else if (!this.recommended) {
      this.recommended = true;
      this.dirty = true;
      this.log('LEARN', '-', `challenger beats champion (${c.n} trades, avg ${pct(c.avgPct)} vs ${pct(k.avgPct)}) — promote it in the LEARN tab`);
    }
  }

  promote(note = 'manual promote') {
    if (!this.challenger) return { ok: false, error: 'no challenger' };
    this.champion = { ...this.challenger };
    this.challenger = null;
    this.recommended = false;
    this.history.push({ t: Date.now(), weights: { ...this.champion }, note, duel: this.duel.summary() });
    this.duel.reset();
    this.log('LEARN', '-', `PROMOTED → champion ${fmtW(this.champion)} (${note})`);
    this.save(true);
    return { ok: true, champion: this.champion };
  }

  rollback() {
    if (this.history.length < 2) return { ok: false, error: 'nothing to roll back to' };
    const prev = this.history[this.history.length - 2];
    this.champion = { ...prev.weights };
    this.history.push({ t: Date.now(), weights: { ...this.champion }, note: 'rollback' });
    this.challenger = null;
    this.recommended = false;
    this.duel.reset();
    this.log('LEARN', '-', `ROLLBACK → champion ${fmtW(this.champion)}`);
    this.save(true);
    return { ok: true, champion: this.champion };
  }

  summary() {
    return {
      mode: this.mode,
      champion: this.champion,
      challenger: this.challenger,
      recommended: this.recommended,
      samples: this.samples.length,
      pending: this.pending.length,
      minSamples: this.cfg.LEARN_MIN_SAMPLES,
      minTrades: this.cfg.LEARN_MIN_TRADES,
      sampleSec: this.cfg.LEARN_SAMPLE_SEC, horizonMin: this.cfg.LEARN_HORIZON_MIN, everyH: this.cfg.LEARN_EVERY_H, windowDays: this.cfg.LEARN_WINDOW_DAYS,
      lastTrain: this.lastTrainResult,
      nextTrainAt: this.lastTrain ? this.lastTrain + this.cfg.LEARN_EVERY_H * 3_600_000 : null,
      duel: this.duel.summary(),
      history: this.history.slice(-10),
    };
  }
}

const pct = (v) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(3)}%`);
const fmtW = (w) => KEYS.map((k) => `${k.slice(0, 3)} ${w[k].toFixed(2)}`).join(' ');
