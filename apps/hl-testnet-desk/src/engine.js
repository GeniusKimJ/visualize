// Trading engine: signals -> ranking -> (optional LLM review) -> risk checks -> broker.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Market } from './market.js';
import { computeSignals, SIGNAL_KEYS, SIGNAL_LABELS } from './signals.js';
import { PaperBroker } from './broker/paper.js';
import { TestnetBroker } from './broker/testnet.js';
import { ReviewPanel } from './llm.js';
import { ShadowBook } from './shadow.js';
import { Learner, KEYS as LEARN_KEYS } from './learn.js';
import { roundSize } from './hl/format.js';

const HIST = 90;          // signal history points per coin (sparklines)
const LOG_MAX = 400;
const EQUITY_MAX = 2000;

const utcDay = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
const fmtPx = (p) => (p >= 1000 ? p.toFixed(1) : p >= 1 ? p.toFixed(3) : p.toPrecision(4));

export class Engine extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.market = new Market(cfg.DATA_NET, cfg.COINS);
    this.llm = new ReviewPanel(cfg);
    this.dataFile = path.join(cfg.ROOT, 'data', `${cfg.MODE}-state.json`);
    this.saved = this.load();
    this.shadow = new ShadowBook(cfg, this.saved?.shadow);
    this.learner = new Learner(cfg, (tag, coin, text) => this.log(tag, coin, text));
    this.entrySignals = {}; // coin -> signal values at entry (stored with the trade)
    this.trades = this.saved?.trades ?? [];
    this.equityCurve = this.saved?.equityCurve ?? [];
    this.dayStart = this.saved?.dayStart ?? null;
    this.logLines = [];
    this.seq = 0;
    this.paused = false;
    this.halted = false;
    this.haltReason = '';
    this.analysis = {};   // coin -> latest computeSignals output
    this.hist = {};       // coin -> { key: [values] }
    this.cooldown = {};   // coin -> until ts
    this.lastSkipLog = {};
    this.focus = null;    // coin the ring is showing
    this.verdict = { text: 'WARMING UP', dir: 0, coin: null };
    this.pending = null;  // candidate under LLM review
    this.chartCoin = null;
    this.busy = false;
    this.ticker = [];
  }

  load() {
    try { return JSON.parse(fs.readFileSync(this.dataFile, 'utf8')); } catch { return null; }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
      fs.writeFileSync(this.dataFile, JSON.stringify({
        broker: this.broker.serialize(),
        trades: this.trades.slice(-2000),
        equityCurve: this.equityCurve.slice(-EQUITY_MAX),
        dayStart: this.dayStart,
        shadow: this.shadow.serialize(),
      }));
    } catch (e) { console.error('[engine] save failed', e.message); }
  }

  log(tag, coin, text, pnl) {
    const line = { id: ++this.seq, t: Date.now(), tag, coin, text, pnl: pnl ?? null };
    this.logLines.push(line);
    if (this.logLines.length > LOG_MAX) this.logLines.shift();
    if (['OPEN', 'TAKE', 'STOP', 'CLOSE', 'VETO', 'HALT', 'WARN', 'KILL'].includes(tag)) {
      this.ticker.push(`${tag} ${coin} ${text}${pnl != null ? ` ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}` : ''}`);
      if (this.ticker.length > 20) this.ticker.shift();
    }
    const p = pnl != null ? ` ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}` : '';
    console.log(`${new Date(line.t).toISOString().slice(11, 19)} ${tag.padEnd(5)} ${String(coin).padEnd(5)} ${text}${p}`);
  }

  async start() {
    const cfg = this.cfg;
    this.log('SEED', '-', `mode=${cfg.MODE} data=${cfg.DATA_NET} lev=${cfg.LEVERAGE}x alloc=${(cfg.ALLOC_PCT * 100).toFixed(0)}% maxPos=${cfg.MAX_POSITIONS}`);
    const { coins, skipped, missing } = await this.market.init();
    this.log('SEED', '-', `watching ${coins.join(' ')}`);
    if (skipped.length) this.log('SKIP', '-', 'broken markets skipped: ' + skipped.join(', '));
    if (missing.length) this.log('SKIP', '-', `not listed on ${cfg.DATA_NET}: ${missing.join(' ')}`);
    this.chartCoin = coins[0];
    this.focus = coins[0];

    this.broker = cfg.MODE === 'testnet'
      ? new TestnetBroker(cfg, this.market, (tag, coin, text) => this.log(tag, coin, text))
      : new PaperBroker(cfg, this.saved?.broker);
    const b = await this.broker.init(this.saved?.broker);
    this.log('SEED', '-', b.note);
    if (this.llm.enabled) this.log('SEED', '-', `LLM review ON · ${this.llm.label} · combine=${this.llm.combine}`);
    else this.log('SEED', '-', 'LLM review OFF (rule-based only)');
    if (this.learner.enabled) this.log('SEED', '-', `self-learning ${this.learner.mode} · ${this.learner.samples.length} samples · champion weights ${LEARN_KEYS.map((k) => `${k.slice(0, 3)} ${this.learner.champion[k].toFixed(2)}`).join(' ')}`);
    if (this.llm.missing.length) this.log('WARN', '-', 'LLM provider skipped, key missing: ' + this.llm.missing.join(', '));

    this.market.on('error', (e) => {
      if (this.market.errors % 10 === 1) this.log('WARN', '-', 'market data: ' + e.message);
    });
    this.market.start();
    // give the book/trades round-robin a moment before trading
    setTimeout(() => {
      this.loop = setInterval(() => this.tick().catch((e) => this.log('WARN', '-', 'tick: ' + e.message)), 2000);
    }, 4000);
  }

  stop() { clearInterval(this.loop); this.market.stop(); this.save(); this.learner.save(true); }

  equity() { return this.broker.equity(this.market); }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try { await this.step(); } finally { this.busy = false; }
  }

  async withLock(fn) {
    while (this.busy) await new Promise((res) => setTimeout(res, 100));
    this.busy = true;
    try { return await fn(); } finally { this.busy = false; }
  }

  async step() {
    const cfg = this.cfg;
    const now = Date.now();

    // 1. signals
    for (const coin of this.market.coins) {
      const a = computeSignals(this.market.state[coin], cfg, this.learner.champion);
      this.analysis[coin] = a;
      const h = (this.hist[coin] ||= Object.fromEntries([...SIGNAL_KEYS, 'score'].map((k) => [k, []])));
      for (const k of SIGNAL_KEYS) h[k].push(k === 'vol' ? a.atrPct * 100 : a.signals[k].v);
      h.score.push(a.score);
      for (const k in h) if (h[k].length > HIST) h[k].shift();
    }

    // 1a. self-learning: sample features, virtual duel, scheduled training
    try { this.learner.onTick(this.market, this.analysis, now); } catch (e) { this.log('WARN', '-', 'learn: ' + e.message); }

    // 1b. shadow book (virtual follow-up of every reviewed candidate)
    for (const r of this.shadow.update((c) => this.market.state[c]?.mid)) {
      const vs = Object.entries(r.votes).filter(([n]) => n !== 'combined').map(([n, d]) => `${n}:${d === 'approve' ? '✓' : '✗'}`).join(' ');
      this.log('SHDW', r.coin, `${r.side} ${r.how} ${r.pct >= 0 ? '+' : ''}${r.pct.toFixed(2)}% · ${vs}`);
      this.shadowDirty = true;
    }

    // 2. broker housekeeping (fills, stops, funding)
    const closed = await this.broker.onTick(this.market);
    for (const t of closed) this.recordTrade(t);

    // 3. equity / daily loss limit
    const eq = this.equity();
    const day = utcDay(now);
    if (!this.dayStart || this.dayStart.day !== day) {
      this.dayStart = { day, equity: eq };
      if (this.halted && this.haltReason === 'daily loss limit') { this.halted = false; this.log('SEED', '-', 'new UTC day — daily limit reset'); }
    }
    const last = this.equityCurve[this.equityCurve.length - 1];
    if (!last || now - last.t > 30_000) {
      this.equityCurve.push({ t: now, v: eq });
      if (this.equityCurve.length > EQUITY_MAX) this.equityCurve.shift();
      if (this.equityCurve.length % 10 === 0 || this.shadowDirty) { this.save(); this.shadowDirty = false; }
    }
    const ddPct = this.dayStart.equity > 0 ? ((this.dayStart.equity - eq) / this.dayStart.equity) * 100 : 0;
    if (!this.halted && ddPct >= cfg.DAILY_LOSS_LIMIT_PCT) {
      this.halted = true;
      this.haltReason = 'daily loss limit';
      this.log('HALT', '-', `daily loss ${ddPct.toFixed(2)}% ≥ ${cfg.DAILY_LOSS_LIMIT_PCT}% — closing all, no new entries today`);
      await this.closeAll('daily loss limit');
    }

    // 4. manage open positions (time stop / signal flip)
    for (const p of this.broker.positions(this.market)) {
      if (p.managed === false) continue;
      const a = this.analysis[p.coin];
      const dir = p.side === 'long' ? 1 : -1;
      if (p.openedAt && now - p.openedAt > cfg.TIME_STOP_MIN * 60_000) {
        await this.closePosition(p.coin, `time stop ${cfg.TIME_STOP_MIN}m`);
      } else if (a && dir * a.score < -cfg.ENTRY_THRESHOLD) {
        await this.closePosition(p.coin, 'signal flipped');
      }
    }

    // 5. rank & pick focus
    const ranked = this.market.coins
      .map((c) => ({ coin: c, ...this.analysis[c] }))
      .sort((x, y) => Math.abs(y.score) - Math.abs(x.score));
    const positions = this.broker.positions(this.market);
    const held = new Set(positions.map((p) => p.coin));
    const top = ranked[0];
    if (this.pending) this.focus = this.pending.coin;
    else if (positions.length) this.focus = positions[positions.length - 1].coin;
    else this.focus = top.coin;

    // 6. entries
    if (this.paused || this.halted || this.pending) return this.setVerdict(ranked, positions);
    if (positions.length >= cfg.MAX_POSITIONS) return this.setVerdict(ranked, positions);

    for (const r of ranked) {
      if (held.has(r.coin)) continue;
      const strength = Math.abs(r.score);
      if (strength < cfg.ENTRY_THRESHOLD) {
        this.maybeSkip(r.coin, `${r.score >= 0 ? '+' : ''}${r.score.toFixed(2)} below threshold ${cfg.ENTRY_THRESHOLD} — negative edge`);
        break; // ranked: nothing below can pass
      }
      if (!r.ready) { this.maybeSkip(r.coin, 'warming up (collecting book / OI / trades)'); continue; }
      if (!r.volOk) { this.maybeSkip(r.coin, `volatility ${r.signals.vol.note} (ATR ${(r.atrPct * 100).toFixed(2)}%)`); continue; }
      if ((this.cooldown[r.coin] || 0) > now) { this.maybeSkip(r.coin, 'cooldown (recent exit or veto)'); continue; }
      this.log('RANK', r.coin, `score ${r.score >= 0 ? '+' : ''}${r.score.toFixed(2)} · p(up) ${r.pUp.toFixed(2)} · ${r.signals.momentum.note}, ${r.signals.flow.note}`);
      await this.propose(r);
      break;
    }
    this.setVerdict(ranked, this.broker.positions(this.market));
  }

  maybeSkip(coin, why) {
    const now = Date.now();
    if ((this.lastSkipLog[coin] || 0) + 45_000 > now) return;
    this.lastSkipLog[coin] = now;
    this.log('SKIP', coin, why);
  }

  buildOrder(r) {
    const cfg = this.cfg;
    const st = this.market.state[r.coin];
    const asset = this.market.assets[r.coin];
    const side = r.score > 0 ? 'long' : 'short';
    const dir = side === 'long' ? 1 : -1;
    const lev = Math.min(cfg.LEVERAGE, asset.maxLeverage);
    const eq = this.equity();
    let margin = eq * cfg.ALLOC_PCT;
    if (r.atrPct > cfg.MAX_ATR_PCT / 2) margin *= 0.5; // de-risk in high vol
    const notional = margin * lev;
    const size = roundSize(notional / st.mid, asset.szDecimals);
    const stopDist = Math.max(r.atr5 * cfg.SL_ATR, st.mid * cfg.MIN_STOP_PCT);
    const tpDist = Math.max(r.atr5 * cfg.TP_ATR, stopDist * 1.5);
    return {
      coin: r.coin, side, lev, size, refPx: st.mid,
      sl: st.mid - dir * stopDist, tp: st.mid + dir * tpDist,
      notional: size * st.mid, margin,
    };
  }

  async propose(r) {
    const order = this.buildOrder(r);
    if (order.notional < 11) { this.maybeSkip(r.coin, `order too small ($${order.notional.toFixed(2)} < $11 min)`); return; }
    if (!this.llm.enabled) return this.enter(order, r);

    this.pending = { coin: r.coin, side: order.side, since: Date.now() };
    const s = r.signals;
    const st = this.market.state[r.coin];
    const candidate = {
      coin: r.coin, side: order.side, leverage: order.lev,
      entry: +fmtPx(order.refPx), stop: +fmtPx(order.sl), takeProfit: +fmtPx(order.tp),
      score: +r.score.toFixed(3), atr5mPct: +(r.atrPct * 100).toFixed(3),
      signals: Object.fromEntries(['momentum', 'flow', 'funding', 'oi', 'liq'].map((k) => [k, { value: +s[k].v.toFixed(3), note: s[k].note }])),
      fundingHourly: st.funding, change24hPct: st.prevDayPx ? +(((st.mid - st.prevDayPx) / st.prevDayPx) * 100).toFixed(2) : null,
      last20Closes1m: st.candles.slice(-20).map((c) => +fmtPx(c.c)),
      recentTrades: this.trades.slice(-5).map((t) => ({ coin: t.coin, side: t.side, pnl: +t.pnl.toFixed(2), reason: t.reason })),
    };
    this.log('ASK', r.coin, `${this.llm.reviewers.map((x) => x.name).join(' + ')} reviewing ${order.side.toUpperCase()} ${order.lev}x…`);
    this.llm.review(candidate).then(async (v) => {
      this.pending = null;
      for (const x of v.votes) {
        this.log('VOTE', r.coin, `${x.name} ${x.decision === 'approve' ? '✓' : '✗'}${x.failed ? ' (failed)' : ` ${x.confidence.toFixed(2)}`} · ${x.reason} (${(x.latencyMs / 1000).toFixed(1)}s)`);
      }
      this.shadow.add({ coin: r.coin, side: order.side, entry: order.refPx, sl: order.sl, tp: order.tp, votes: v.votes, final: v.decision });
      const tally = `${v.votes.filter((x) => x.decision === 'approve').length}/${v.votes.length} approve · rule ${v.rule}`;
      if (v.decision !== 'approve') {
        this.log('VETO', r.coin, tally);
        this.cooldown[r.coin] = Date.now() + 60_000;
        return;
      }
      // re-check: the signal must still be there after the review latency
      const fresh = this.analysis[r.coin];
      if (!fresh || Math.sign(fresh.score) !== Math.sign(r.score) || Math.abs(fresh.score) < this.cfg.ENTRY_THRESHOLD * 0.8) {
        this.log('SKIP', r.coin, `approved (${tally}) but signal faded during review`);
        return;
      }
      if (this.paused || this.halted) return;
      this.log('OK', r.coin, tally);
      await this.withLock(() => this.enter(this.buildOrder({ ...r, ...fresh, coin: r.coin }), fresh));
    });
  }

  async enter(order, r) {
    const pos = this.broker.positions(this.market);
    if (pos.length >= this.cfg.MAX_POSITIONS || pos.some((p) => p.coin === order.coin)) return;
    this.log('OPEN', order.coin, `${order.side.toUpperCase()} ${order.coin} ${order.lev}x · $${order.notional.toFixed(0)} notional · SL ${fmtPx(order.sl)} · TP ${fmtPx(order.tp)}`);
    let res;
    try { res = await this.broker.open(order); }
    catch (e) { res = { ok: false, error: e.message }; }
    if (!res.ok) {
      this.log('WARN', order.coin, 'entry failed: ' + res.error);
      this.cooldown[order.coin] = Date.now() + this.cfg.COOLDOWN_SEC * 1000;
      return;
    }
    this.log('FILL', order.coin, `filled ${res.size} @ ${fmtPx(res.fillPx)}`);
    if (r?.signals) this.entrySignals[order.coin] = { score: +r.score.toFixed(4), ...Object.fromEntries(LEARN_KEYS.map((k) => [k, +r.signals[k].v.toFixed(4)])), atrPct: +(r.atrPct * 100).toFixed(4) };
    this.verdict = { coin: order.coin, dir: order.side === 'long' ? 1 : -1, text: `${order.side === 'long' ? 'LONG' : 'SHORT'} ${order.coin} ${order.lev}x`, at: Date.now(), score: r?.score };
  }

  async closePosition(coin, reason) {
    let res;
    try { res = await this.broker.close(coin, reason, this.market); }
    catch (e) { res = { ok: false, error: e.message }; }
    if (!res.ok) { this.log('WARN', coin, `close failed (${reason}): ${res.error}`); return; }
    if (res.trade) this.recordTrade(res.trade);
  }

  async closeAll(reason) {
    for (const p of this.broker.positions(this.market)) {
      if (p.managed === false) continue;
      await this.closePosition(p.coin, reason);
    }
  }

  recordTrade(t) {
    if (this.entrySignals[t.coin]) { t.signals = this.entrySignals[t.coin]; delete this.entrySignals[t.coin]; }
    this.trades.push(t);
    this.cooldown[t.coin] = Date.now() + this.cfg.COOLDOWN_SEC * 1000;
    const tag = t.reason === 'take profit' ? 'TAKE' : t.reason === 'stop' || t.reason === 'LIQUIDATED' ? 'STOP' : 'CLOSE';
    this.log(tag, t.coin, `${t.side} ${t.lev}x ${fmtPx(t.entry)} → ${fmtPx(t.exit)} · ${t.reason}`, t.pnl);
    this.verdict = { coin: t.coin, dir: 0, text: `CLOSED ${t.coin} ${t.pnl >= 0 ? '+' : '-'}$${Math.abs(t.pnl).toFixed(2)}`, at: Date.now(), pnl: t.pnl };
    this.save();
  }

  setVerdict(ranked, positions) {
    const now = Date.now();
    if (this.verdict.at && now - this.verdict.at < 8000) return; // keep event verdicts visible briefly
    if (this.halted) { this.verdict = { coin: null, dir: 0, text: 'HALTED' }; return; }
    if (this.paused) { this.verdict = { coin: null, dir: 0, text: 'PAUSED' }; return; }
    if (this.pending) { this.verdict = { coin: this.pending.coin, dir: this.pending.side === 'long' ? 1 : -1, text: `REVIEW ${this.pending.coin}` }; return; }
    if (positions.length) {
      const p = positions[positions.length - 1];
      this.verdict = { coin: p.coin, dir: p.side === 'long' ? 1 : -1, text: `${p.side === 'long' ? 'LONG' : 'SHORT'} ${p.coin} ${p.lev}x` };
      return;
    }
    const t = ranked[0];
    if (!t) return;
    const edge = Math.abs(t.score) - this.cfg.ENTRY_THRESHOLD;
    this.verdict = { coin: t.coin, dir: 0, text: edge < 0 ? `SKIP ${t.coin} · edge < 0` : `WATCH ${t.coin}` };
  }

  // ---- control -----------------------------------------------------------
  pause() { this.paused = true; this.log('SEED', '-', 'paused — no new entries (open positions keep their stops)'); }
  resume() {
    this.paused = false;
    if (this.halted && this.haltReason === 'kill switch') { this.halted = false; this.haltReason = ''; }
    this.log('SEED', '-', 'resumed');
  }
  async kill() {
    this.halted = true;
    this.haltReason = 'kill switch';
    this.log('KILL', '-', 'kill switch — closing all managed positions, entries disabled');
    await this.withLock(() => this.closeAll('kill switch'));
  }
  setChart(coin) { if (this.market.assets[coin]) this.chartCoin = coin; }

  /** Runtime-tunable parameters (bounded). Returns the applied values. */
  setParams(p, source = 'api') {
    const cfg = this.cfg;
    const applied = {};
    const bound = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v)));
    if (p.entry_threshold != null && Number.isFinite(+p.entry_threshold)) applied.ENTRY_THRESHOLD = cfg.ENTRY_THRESHOLD = bound(p.entry_threshold, 0.1, 0.9);
    if (p.max_positions != null && Number.isFinite(+p.max_positions)) applied.MAX_POSITIONS = cfg.MAX_POSITIONS = Math.round(bound(p.max_positions, 0, 5));
    if (p.leverage != null && Number.isFinite(+p.leverage)) applied.LEVERAGE = cfg.LEVERAGE = Math.round(bound(p.leverage, 1, cfg.LEVERAGE_HARD_CAP));
    if (Object.keys(applied).length) this.log('SEED', '-', `params changed via ${source}: ${JSON.stringify(applied)} (until restart)`);
    return applied;
  }

  /** Compact state for chat / MCP clients. */
  summary() {
    const s = this.snapshot();
    const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
    return {
      mode: s.mode, data: s.dataNet, paused: s.paused, halted: s.halted, haltReason: s.haltReason || null,
      wallet: { equity: r2(s.wallet.equity), todayPnl: r2(s.wallet.today), allTimePnl: r2(s.wallet.allTime) },
      today: { longs: s.stats.longs.n, shorts: s.stats.shorts.n, pnl: r2(s.stats.longs.pnl + s.stats.shorts.pnl) },
      params: { entry_threshold: this.cfg.ENTRY_THRESHOLD, max_positions: this.cfg.MAX_POSITIONS, leverage: this.cfg.LEVERAGE },
      verdict: s.verdict.text,
      positions: s.positions.map((p) => ({ coin: p.coin, side: p.side, lev: p.lev, entry: p.entry, mark: p.mark, upnl: r2(p.upnl), sl: p.sl, tp: p.tp })),
      scores: s.coins.map((c) => ({ coin: c.coin, score: r2(c.score), px: c.px })).sort((a, b) => Math.abs(b.score) - Math.abs(a.score)),
      llm: s.llm.enabled ? { reviewers: s.llm.model, combine: s.llm.combine } : 'off',
      lastLog: s.log.slice(-12).map((l) => `${new Date(l.t).toISOString().slice(11, 19)} ${l.tag} ${l.coin} ${l.text}${l.pnl != null ? ` ${l.pnl >= 0 ? '+' : ''}${l.pnl.toFixed(2)}` : ''}`),
    };
  }

  // ---- snapshot for the dashboard ---------------------------------------
  snapshot() {
    const cfg = this.cfg;
    const eq = this.equity();
    const start = this.broker.startEquity || eq;
    const dayEq = this.dayStart?.equity ?? eq;
    const todayStart = Date.parse(utcDay() + 'T00:00:00Z');
    const today = this.trades.filter((t) => t.closedAt >= todayStart);
    const side = (s) => {
      const ts = today.filter((t) => t.side === s);
      return { n: ts.length, pnl: ts.reduce((a, t) => a + t.pnl, 0), wins: ts.filter((t) => t.pnl > 0).length };
    };
    const coinsPnl = {};
    for (const t of this.trades) {
      const c = (coinsPnl[t.coin] ||= { pnl: 0, n: 0, wins: 0 });
      c.pnl += t.pnl; c.n++; if (t.pnl > 0) c.wins++;
    }
    const focus = this.focus;
    const fa = this.analysis[focus];
    const chart = this.chartCoin;
    const positions = this.broker.positions(this.market);
    return {
      t: Date.now(),
      mode: cfg.MODE,
      dataNet: cfg.DATA_NET,
      paused: this.paused,
      halted: this.halted,
      haltReason: this.haltReason,
      account: cfg.MODE === 'testnet' ? this.broker.account : null,
      risk: { lev: cfg.LEVERAGE, alloc: cfg.ALLOC_PCT, maxPos: cfg.MAX_POSITIONS, threshold: cfg.ENTRY_THRESHOLD, dailyLimit: cfg.DAILY_LOSS_LIMIT_PCT },
      wallet: { equity: eq, start, allTime: eq - start, dayStart: dayEq, today: eq - dayEq, mult: dayEq > 0 ? eq / dayEq : 1 },
      stats: { longs: side('long'), shorts: side('short'), total: this.trades.length, todayN: today.length },
      verdict: this.verdict,
      focus,
      focusScore: fa ? { score: fa.score, pUp: fa.pUp, edge: Math.abs(fa.score) - cfg.ENTRY_THRESHOLD } : null,
      signals: fa ? SIGNAL_KEYS.map((k) => ({
        key: k, label: SIGNAL_LABELS[k],
        v: k === 'vol' ? fa.atrPct * 100 : fa.signals[k].v,
        note: fa.signals[k].note,
        hist: this.hist[focus]?.[k] ?? [],
      })) : [],
      coins: this.market.coins.map((c) => {
        const st = this.market.state[c];
        const a = this.analysis[c];
        return { coin: c, px: st.mid, chg: st.prevDayPx ? (st.mid - st.prevDayPx) / st.prevDayPx : 0, score: a?.score ?? 0, held: positions.some((p) => p.coin === c), ...(coinsPnl[c] || { pnl: 0, n: 0, wins: 0 }) };
      }),
      positions,
      trades: this.trades.slice(-60),
      log: this.logLines.slice(-160),
      ticker: this.ticker.slice(-12),
      equity: this.equityCurve.slice(-720),
      chart: chart ? {
        coin: chart,
        candles: this.market.state[chart].candles.slice(-120),
        px: this.market.state[chart].mid,
        position: positions.find((p) => p.coin === chart) || null,
        marks: this.trades.filter((t) => t.coin === chart).slice(-20).map((t) => ({ t: t.openedAt, px: t.entry, side: t.side, kind: 'entry' }))
          .concat(this.trades.filter((t) => t.coin === chart).slice(-20).map((t) => ({ t: t.closedAt, px: t.exit, side: t.side, kind: 'exit', pnl: t.pnl }))),
      } : null,
      llm: {
        enabled: this.llm.enabled,
        model: this.llm.label,
        combine: this.llm.combine,
        missing: this.llm.missing,
        pending: this.pending,
        last: this.llm.last,
        reviewers: this.llm.reviewers.map((x) => {
          const st = this.llm.stats[x.name];
          return { name: x.name, model: x.model, calls: st.calls, failed: st.failed, avgLatencyMs: st.calls ? st.latencySum / st.calls : null, last: st.last };
        }),
        shadow: this.shadow.summary(),
      },
      health: { lastOk: this.market.lastOk, errors: this.market.errors },
      learn: this.learner.enabled ? this.learner.summary() : { mode: 'off' },
    };
  }
}
