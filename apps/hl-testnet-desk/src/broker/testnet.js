// Live broker on Hyperliquid TESTNET.
// - Entries: aggressive IOC limit orders (market with bounded slippage).
// - Exits: exchange-native reduce-only SL/TP trigger orders, so stops survive a bot crash.
// - State is reconciled from clearinghouseState every few seconds.
import { InfoClient } from '../hl/info.js';
import { ExchangeClient } from '../hl/exchange.js';
import { roundSize } from '../hl/format.js';

function statusOf(res) {
  if (res?.status !== 'ok') return { error: typeof res?.response === 'string' ? res.response : JSON.stringify(res) };
  const s = res.response?.data?.statuses?.[0];
  if (!s) return { error: 'no status' };
  if (typeof s === 'string') return { info: s };
  if (s.error) return { error: s.error };
  if (s.filled) return { filled: s.filled, oid: s.filled.oid };
  if (s.resting) return { oid: s.resting.oid };
  return { info: JSON.stringify(s) };
}

export class TestnetBroker {
  constructor(cfg, market, log) {
    this.cfg = cfg;
    this.market = market;
    this.log = log;
    this.name = 'testnet';
    if (!cfg.HL_API_PRIVATE_KEY) {
      throw new Error('MODE=testnet requires HL_API_PRIVATE_KEY (testnet API wallet key). See README.');
    }
    this.ex = new ExchangeClient(cfg.HL_API_PRIVATE_KEY);
    this.info = new InfoClient('testnet');
    this.account = (cfg.HL_ACCOUNT_ADDRESS || this.ex.agentAddress).toLowerCase();
    this.accountValue = 0;
    this.startEquity = null;
    this.exPos = new Map();   // coin -> exchange position
    this.meta = new Map();    // coin -> bot-managed metadata
    this.levSet = new Map();  // coin -> leverage already set
    this.lastSync = 0;
  }

  serialize() { return { startEquity: this.startEquity }; }

  async init(saved) {
    await this.sync();
    this.startEquity = saved?.startEquity ?? this.accountValue;
    const note = `testnet account ${this.account.slice(0, 6)}…${this.account.slice(-4)} · agent ${this.ex.agentAddress.slice(0, 6)}… · value $${this.accountValue.toFixed(2)}`;
    if (this.accountValue <= 0) {
      this.log('WARN', '-', 'testnet account value is 0 — claim testnet USDC from the faucet first');
    }
    for (const c of this.exPos.keys()) this.log('WARN', c, 'existing position found — not managed by the bot');
    return { equity: this.accountValue, note };
  }

  async sync() {
    const ch = await this.info.clearinghouseState(this.account);
    this.accountValue = Number(ch.marginSummary?.accountValue ?? 0);
    this.exPos.clear();
    for (const ap of ch.assetPositions || []) {
      const p = ap.position;
      const szi = Number(p.szi);
      if (!szi) continue;
      this.exPos.set(p.coin, {
        coin: p.coin,
        szi,
        entry: Number(p.entryPx),
        upnl: Number(p.unrealizedPnl),
        liqPx: p.liquidationPx ? Number(p.liquidationPx) : null,
        lev: p.leverage?.value ?? null,
        margin: Number(p.marginUsed),
      });
    }
    this.lastSync = Date.now();
  }

  equity() { return this.accountValue; }

  positions(market) {
    return [...this.exPos.values()].map((p) => {
      const m = this.meta.get(p.coin);
      const mark = market.state[p.coin]?.mid ?? p.entry;
      const side = p.szi > 0 ? 'long' : 'short';
      const size = Math.abs(p.szi);
      return {
        coin: p.coin, side, size, entry: p.entry, mark,
        upnl: (side === 'long' ? 1 : -1) * (mark - p.entry) * size,
        lev: p.lev, margin: p.margin, liqPx: p.liqPx,
        sl: m?.sl ?? null, tp: m?.tp ?? null,
        openedAt: m?.openedAt ?? null, managed: !!m,
      };
    });
  }

  async ensureLeverage(coin, lev) {
    if (this.levSet.get(coin) === lev) return;
    const a = this.market.assets[coin];
    const res = await this.ex.updateLeverage(a.index, lev, false);
    if (res?.status !== 'ok') throw new Error('updateLeverage failed: ' + JSON.stringify(res));
    this.levSet.set(coin, lev);
  }

  async open({ coin, side, size, refPx, sl, tp, lev }) {
    if (this.exPos.has(coin) || this.meta.has(coin)) return { ok: false, error: 'already in position' };
    const a = this.market.assets[coin];
    const isBuy = side === 'long';
    await this.ensureLeverage(coin, lev);
    const st = statusOf(await this.ex.marketOrder(a.index, isBuy, size, refPx, a.szDecimals, this.cfg.ORDER_SLIPPAGE));
    if (st.error) return { ok: false, error: st.error };
    if (!st.filled) return { ok: false, error: 'IOC not filled: ' + (st.info || '') };
    const filledSz = roundSize(Number(st.filled.totalSz), a.szDecimals);
    const fillPx = Number(st.filled.avgPx);
    const meta = { side, sl, tp, lev, entry: fillPx, size: filledSz, openedAt: Date.now(), entryOid: st.oid, slOid: null, tpOid: null };
    this.meta.set(coin, meta);

    const slRes = statusOf(await this.ex.triggerOrder(a.index, !isBuy, filledSz, sl, 'sl', a.szDecimals));
    if (slRes.error) {
      this.log('WARN', coin, 'stop order rejected: ' + slRes.error + ' — closing position');
      await this.close(coin, 'stop placement failed');
      return { ok: false, error: 'stop rejected: ' + slRes.error };
    }
    meta.slOid = slRes.oid ?? null;
    const tpRes = statusOf(await this.ex.triggerOrder(a.index, !isBuy, filledSz, tp, 'tp', a.szDecimals));
    if (tpRes.error) this.log('WARN', coin, 'TP order rejected: ' + tpRes.error + ' (stop still active)');
    meta.tpOid = tpRes.oid ?? null;

    await this.sync().catch(() => {});
    return { ok: true, fillPx, size: filledSz };
  }

  async cancelTriggers(coin) {
    const a = this.market.assets[coin];
    const orders = await this.info.openOrders(this.account);
    for (const o of orders) {
      if (o.coin !== coin || !o.reduceOnly) continue;
      const r = await this.ex.cancel(a.index, o.oid);
      if (r?.status !== 'ok') this.log('WARN', coin, 'cancel failed: ' + JSON.stringify(r));
    }
  }

  async close(coin, reason) {
    const a = this.market.assets[coin];
    const p = this.exPos.get(coin);
    const m = this.meta.get(coin);
    if (m) m.closeReason = reason;
    if (p) {
      const isBuy = p.szi < 0;
      const ref = this.market.state[coin].mid;
      const st = statusOf(await this.ex.marketOrder(a.index, isBuy, Math.abs(p.szi), ref, a.szDecimals, this.cfg.ORDER_SLIPPAGE, true));
      if (st.error) return { ok: false, error: st.error };
    }
    await this.cancelTriggers(coin).catch((e) => this.log('WARN', coin, 'cancel triggers: ' + e.message));
    await this.sync().catch(() => {});
    return { ok: true }; // trade record is produced by onTick() once the position is gone
  }

  async onTick() {
    if (Date.now() - this.lastSync < 4000) return [];
    await this.sync();
    const closed = [];
    for (const [coin, m] of [...this.meta.entries()]) {
      if (this.exPos.has(coin)) continue;
      // position gone: build the trade record from fills
      const fills = (await this.info.userFills(this.account)).filter((f) => f.coin === coin && f.time >= m.openedAt - 5000);
      let pnl = 0, fees = 0, exitPx = null, reason = m.closeReason || 'closed', lastT = 0;
      for (const f of fills) {
        pnl += Number(f.closedPnl);
        fees += Number(f.fee);
        if (Number(f.closedPnl) !== 0 || f.dir?.startsWith('Close')) {
          if (f.time >= lastT) { lastT = f.time; exitPx = Number(f.px); }
          if (!m.closeReason) {
            if (f.oid === m.slOid) reason = 'stop';
            else if (f.oid === m.tpOid) reason = 'take profit';
          }
        }
      }
      await this.cancelTriggers(coin).catch(() => {});
      this.meta.delete(coin);
      closed.push({ coin, side: m.side, lev: m.lev, size: m.size, entry: m.entry, exit: exitPx ?? m.entry, pnl: pnl - fees, fees, reason, openedAt: m.openedAt, closedAt: lastT || Date.now() });
    }
    return closed;
  }
}
