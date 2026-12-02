// Shadow book: every reviewed candidate is followed as a VIRTUAL trade
// (same entry / stop / take-profit / time stop), whether it was approved or vetoed.
// That lets us score each reviewer: did its approvals outperform its vetoes?
// Results are unlevered price moves in %, net of round-trip taker fees.

const RECENT_MAX = 200;

const emptyBucket = () => ({ n: 0, wins: 0, sum: 0 });

export class ShadowBook {
  constructor(cfg, saved) {
    this.cfg = cfg;
    this.open = saved?.open ?? [];
    this.stats = saved?.stats ?? {};   // name -> { approve: bucket, veto: bucket }
    this.recent = saved?.recent ?? [];
    this.seq = saved?.seq ?? 0;
  }

  serialize() { return { open: this.open, stats: this.stats, recent: this.recent.slice(-RECENT_MAX), seq: this.seq }; }

  add({ coin, side, entry, sl, tp, votes, final }) {
    const v = {};
    for (const x of votes) if (!x.failed) v[x.name] = x.decision;
    v.combined = final;
    this.open.push({ id: ++this.seq, coin, side, entry, sl, tp, openedAt: Date.now(), votes: v });
  }

  /** @param {(coin:string)=>number|undefined} midOf */
  update(midOf, now = Date.now()) {
    const resolved = [];
    const fee = this.cfg.TAKER_FEE ?? 0.00045;
    const tStop = (this.cfg.TIME_STOP_MIN ?? 30) * 60_000;
    this.open = this.open.filter((s) => {
      const mid = midOf(s.coin);
      if (!(mid > 0)) return true;
      const dir = s.side === 'long' ? 1 : -1;
      let exit = null, how = null;
      if (dir * (mid - s.sl) <= 0) { exit = s.sl; how = 'stop'; }
      else if (dir * (mid - s.tp) >= 0) { exit = s.tp; how = 'take profit'; }
      else if (now - s.openedAt > tStop) { exit = mid; how = 'time stop'; }
      if (exit == null) return true;
      const pct = (dir * (exit - s.entry) / s.entry - 2 * fee) * 100;
      for (const [name, decision] of Object.entries(s.votes)) {
        const st = (this.stats[name] ||= { approve: emptyBucket(), veto: emptyBucket() });
        const b = st[decision];
        b.n++; b.sum += pct; if (pct > 0) b.wins++;
      }
      const r = { ...s, exit, how, pct, closedAt: now };
      this.recent.push(r);
      if (this.recent.length > RECENT_MAX) this.recent.shift();
      resolved.push(r);
      return false;
    });
    return resolved;
  }

  summary() {
    const out = {};
    for (const [name, st] of Object.entries(this.stats)) {
      const f = (b) => ({ n: b.n, winRate: b.n ? b.wins / b.n : null, avgPct: b.n ? b.sum / b.n : null });
      const a = f(st.approve), v = f(st.veto);
      out[name] = { approve: a, veto: v, edge: a.avgPct != null && v.avgPct != null ? a.avgPct - v.avgPct : null };
    }
    return { reviewers: out, open: this.open.length, recent: this.recent.slice(-30) };
  }
}
