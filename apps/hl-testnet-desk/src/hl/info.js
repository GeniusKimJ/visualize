// Read-only Hyperliquid /info client.
import { infoUrl } from './constants.js';

export class InfoClient {
  constructor(net) {
    this.net = net;
    this.url = infoUrl(net);
  }

  async post(body, timeoutMs = 10000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`info ${body.type} HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  metaAndAssetCtxs() { return this.post({ type: 'metaAndAssetCtxs' }); }
  allMids() { return this.post({ type: 'allMids' }); }
  l2Book(coin) { return this.post({ type: 'l2Book', coin }); }
  candles(coin, interval, startTime, endTime) {
    return this.post({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime } });
  }
  clearinghouseState(user) { return this.post({ type: 'clearinghouseState', user }); }
  openOrders(user) { return this.post({ type: 'frontendOpenOrders', user }); }
  userFills(user) { return this.post({ type: 'userFills', user }); }
}
