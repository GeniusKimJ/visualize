// Market data store: polls Hyperliquid /info (REST only, rate-limit friendly)
// and keeps per-coin 1m candles, order book, recent trades, funding and OI.
import { EventEmitter } from 'node:events';
import { InfoClient } from './hl/info.js';

const CANDLE_HISTORY = 240;   // 1m bars kept
const OI_HISTORY = 120;       // 15s samples (~30 min)

export class Market extends EventEmitter {
  constructor(net, wantedCoins) {
    super();
    this.net = net;
    this.info = new InfoClient(net);
    this.wanted = wantedCoins;
    this.coins = [];          // tradable subset
    this.assets = {};         // coin -> { index, szDecimals, maxLeverage, onlyIsolated }
    this.state = {};          // coin -> live data
    this.timers = [];
    this.rr = { book: 0, trades: 0, candles: 0 };
    this.errors = 0;
    this.lastOk = 0;
  }

  async init() {
    const [meta, ctxs] = await this.info.metaAndAssetCtxs();
    const skipped = [];
    meta.universe.forEach((u, i) => {
      if (!this.wanted.includes(u.name) || u.isDelisted) return;
      const c = ctxs[i];
      const mark = Number(c.markPx), oracle = Number(c.oraclePx);
      // skip broken markets (common on testnet): mark far from oracle or no impact prices
      if (!(mark > 0) || !(oracle > 0) || Math.abs(mark - oracle) / oracle > 0.05 || !c.impactPxs) {
        skipped.push(`${u.name} (mark ${mark} vs oracle ${oracle})`);
        return;
      }
      this.assets[u.name] = {
        index: i,
        szDecimals: u.szDecimals,
        maxLeverage: u.maxLeverage,
        onlyIsolated: !!u.onlyIsolated,
      };
      this.state[u.name] = {
        coin: u.name,
        mid: mark,
        prevDayPx: Number(c.prevDayPx),
        funding: Number(c.funding),
        oi: Number(c.openInterest),
        oiHist: [],
        candles: [],
        book: null,
        trades: [],
        updatedAt: Date.now(),
      };
    });
    const missing = this.wanted.filter((c) => !this.assets[c] && !skipped.some((s) => s.startsWith(c + ' ')));
    this.coins = this.wanted.filter((c) => this.assets[c]);
    if (!this.coins.length) throw new Error('No tradable coins on ' + this.net);

    await Promise.all(this.coins.map((c) => this.loadCandles(c)));
    return { coins: this.coins, skipped, missing };
  }

  async loadCandles(coin) {
    const end = Date.now();
    const start = end - CANDLE_HISTORY * 60_000;
    const raw = await this.info.candles(coin, '1m', start, end);
    const st = this.state[coin];
    st.candles = raw.map((k) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v })).slice(-CANDLE_HISTORY);
  }

  start() {
    const every = (ms, fn) => {
      const run = async () => {
        try { await fn(); this.lastOk = Date.now(); }
        catch (e) { this.errors++; this.emit('error', e); }
      };
      run();
      this.timers.push(setInterval(run, ms));
    };

    every(2000, () => this.pollMids());
    every(15000, () => this.pollCtxs());
    every(1000, () => this.pollBook());
    every(4000, () => this.pollTrades());
    every(6000, () => this.pollCandles());
  }

  stop() { this.timers.forEach(clearInterval); this.timers = []; }

  async pollMids() {
    const mids = await this.info.allMids();
    const now = Date.now();
    for (const coin of this.coins) {
      const px = Number(mids[coin]);
      if (!(px > 0)) continue;
      const st = this.state[coin];
      st.mid = px;
      st.updatedAt = now;
      // roll the current 1m candle from mids between snapshot refreshes
      const bucket = Math.floor(now / 60_000) * 60_000;
      const last = st.candles[st.candles.length - 1];
      if (!last || last.t < bucket) {
        st.candles.push({ t: bucket, o: px, h: px, l: px, c: px, v: 0 });
        if (st.candles.length > CANDLE_HISTORY) st.candles.shift();
      } else {
        last.c = px;
        if (px > last.h) last.h = px;
        if (px < last.l) last.l = px;
      }
    }
    this.emit('tick');
  }

  async pollCtxs() {
    const [meta, ctxs] = await this.info.metaAndAssetCtxs();
    const now = Date.now();
    meta.universe.forEach((u, i) => {
      const st = this.state[u.name];
      if (!st) return;
      const c = ctxs[i];
      st.funding = Number(c.funding);
      st.oi = Number(c.openInterest);
      st.prevDayPx = Number(c.prevDayPx);
      st.oiHist.push({ t: now, oi: st.oi, px: Number(c.markPx) });
      if (st.oiHist.length > OI_HISTORY) st.oiHist.shift();
    });
  }

  async pollBook() {
    const coin = this.coins[this.rr.book++ % this.coins.length];
    const b = await this.info.l2Book(coin);
    this.state[coin].book = {
      bids: b.levels[0].map((l) => [+l.px, +l.sz]),
      asks: b.levels[1].map((l) => [+l.px, +l.sz]),
      t: b.time,
    };
  }

  async pollTrades() {
    const coin = this.coins[this.rr.trades++ % this.coins.length];
    const trades = await this.info.post({ type: 'recentTrades', coin });
    const st = this.state[coin];
    const seen = new Set(st.trades.map((t) => t.tid));
    for (const t of trades) {
      if (seen.has(t.tid)) continue;
      st.trades.push({ tid: t.tid, side: t.side, px: +t.px, sz: +t.sz, time: t.time });
    }
    const cutoff = Date.now() - 5 * 60_000;
    st.trades = st.trades.filter((t) => t.time >= cutoff).slice(-300);
  }

  async pollCandles() {
    const coin = this.coins[this.rr.candles++ % this.coins.length];
    const end = Date.now();
    const raw = await this.info.candles(coin, '1m', end - 10 * 60_000, end);
    const st = this.state[coin];
    for (const k of raw) {
      const bar = { t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v };
      const idx = st.candles.findIndex((c) => c.t === bar.t);
      if (idx >= 0) st.candles[idx] = bar;
      else if (!st.candles.length || bar.t > st.candles[st.candles.length - 1].t) st.candles.push(bar);
    }
    st.candles.sort((a, b) => a.t - b.t);
    if (st.candles.length > CANDLE_HISTORY) st.candles.splice(0, st.candles.length - CANDLE_HISTORY);
  }
}
