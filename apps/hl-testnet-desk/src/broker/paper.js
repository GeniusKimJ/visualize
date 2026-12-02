// Paper broker: simulated fills on live market data.
// Models taker fee, slippage, hourly funding accrual, SL/TP on mid, and liquidation.

export class PaperBroker {
  constructor(cfg, saved) {
    this.cfg = cfg;
    this.name = 'paper';
    this.balance = saved?.balance ?? cfg.PAPER_START_EQUITY;
    this.startEquity = saved?.startEquity ?? cfg.PAPER_START_EQUITY;
    this.pos = new Map(); // coin -> position
    this.lastTick = Date.now();
  }

  async init() { return { equity: this.balance, note: `paper wallet $${this.balance.toFixed(2)}` }; }

  serialize() { return { balance: this.balance, startEquity: this.startEquity }; }

  equity(market) {
    let u = 0;
    for (const p of this.pos.values()) u += this.upnl(p, market.state[p.coin].mid);
    return this.balance + u;
  }

  upnl(p, mark) { return (p.side === 'long' ? 1 : -1) * (mark - p.entry) * p.size + p.funding; }

  positions(market) {
    return [...this.pos.values()].map((p) => {
      const mark = market.state[p.coin].mid;
      return { ...p, mark, upnl: this.upnl(p, mark) };
    });
  }

  async open({ coin, side, size, refPx, sl, tp, lev }) {
    if (this.pos.has(coin)) return { ok: false, error: 'already in position' };
    const dir = side === 'long' ? 1 : -1;
    const fill = refPx * (1 + dir * this.cfg.PAPER_SLIPPAGE);
    const notional = fill * size;
    const fee = notional * this.cfg.TAKER_FEE;
    const margin = notional / lev;
    if (margin + fee > this.balance) return { ok: false, error: 'insufficient paper balance' };
    this.balance -= fee;
    const liqPx = fill * (1 - dir * (1 / lev) * 0.9);
    this.pos.set(coin, { coin, side, size, entry: fill, sl, tp, lev, margin, liqPx, funding: 0, fees: fee, openedAt: Date.now() });
    return { ok: true, fillPx: fill, size, fee };
  }

  async close(coin, reason, market, exitPx) {
    const p = this.pos.get(coin);
    if (!p) return { ok: false, error: 'no position' };
    const dir = p.side === 'long' ? 1 : -1;
    const ref = exitPx ?? market.state[coin].mid;
    const fill = ref * (1 - dir * this.cfg.PAPER_SLIPPAGE);
    const fee = fill * p.size * this.cfg.TAKER_FEE;
    const gross = dir * (fill - p.entry) * p.size + p.funding;
    const pnl = gross - fee - p.fees;
    this.balance += gross - fee;
    this.pos.delete(coin);
    return {
      ok: true,
      trade: { coin, side: p.side, lev: p.lev, size: p.size, entry: p.entry, exit: fill, pnl, fees: fee + p.fees, reason, openedAt: p.openedAt, closedAt: Date.now() },
    };
  }

  /** Called every engine tick: funding accrual + SL/TP/liquidation checks. Returns closed trades. */
  async onTick(market) {
    const now = Date.now();
    const dtH = (now - this.lastTick) / 3_600_000;
    this.lastTick = now;
    const closed = [];
    for (const p of [...this.pos.values()]) {
      const st = market.state[p.coin];
      const mark = st.mid;
      const dir = p.side === 'long' ? 1 : -1;
      // longs pay positive funding, shorts receive it
      p.funding -= dir * p.size * mark * st.funding * dtH;
      let hit = null, px = null;
      if (dir * (mark - p.liqPx) <= 0) { hit = 'LIQUIDATED'; px = p.liqPx; }
      else if (dir * (mark - p.sl) <= 0) { hit = 'stop'; px = p.sl; }
      else if (dir * (mark - p.tp) >= 0) { hit = 'take profit'; px = p.tp; }
      if (hit) {
        const r = await this.close(p.coin, hit, market, px);
        if (r.ok) closed.push(r.trade);
      }
    }
    return closed;
  }
}
