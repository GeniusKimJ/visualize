// Signed /exchange client — TESTNET ONLY.
import { EXCHANGE_URL } from './constants.js';
import { signL1Action, makeWallet } from './signing.js';
import { priceToWire, sizeToWire } from './format.js';

export class ExchangeClient {
  /**
   * @param {string} agentPrivateKey  API (agent) wallet private key from the testnet app.
   */
  constructor(agentPrivateKey) {
    this.wallet = makeWallet(agentPrivateKey);
    this.lastNonce = 0;
  }

  get agentAddress() { return this.wallet.address; }

  nextNonce() {
    const n = Math.max(Date.now(), this.lastNonce + 1);
    this.lastNonce = n;
    return n;
  }

  async send(action) {
    const nonce = this.nextNonce();
    const signature = await signL1Action(this.wallet, action, null, nonce, false);
    const body = { action, nonce, signature, vaultAddress: null };
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(EXCHANGE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json;
      try { json = JSON.parse(text); } catch { json = { status: 'err', response: text }; }
      if (!res.ok) throw new Error(`exchange HTTP ${res.status}: ${text}`);
      return json;
    } finally {
      clearTimeout(t);
    }
  }

  /** Key order matters: msgpack hashes the object as-is (a,b,p,s,r,t). */
  static orderWire(asset, isBuy, px, sz, reduceOnly, orderType, szDecimals) {
    return {
      a: asset,
      b: isBuy,
      p: priceToWire(px, szDecimals),
      s: sizeToWire(sz, szDecimals),
      r: reduceOnly,
      t: orderType,
    };
  }

  /** Aggressive IOC limit = market order with bounded slippage. */
  marketOrder(asset, isBuy, sz, refPx, szDecimals, slippage = 0.01, reduceOnly = false) {
    const px = isBuy ? refPx * (1 + slippage) : refPx * (1 - slippage);
    const w = ExchangeClient.orderWire(asset, isBuy, px, sz, reduceOnly, { limit: { tif: 'Ioc' } }, szDecimals);
    return this.send({ type: 'order', orders: [w], grouping: 'na' });
  }

  /** Exchange-native stop-loss / take-profit (reduce-only, market on trigger). */
  triggerOrder(asset, isBuy, sz, triggerPx, tpsl, szDecimals) {
    const t = { trigger: { isMarket: true, triggerPx: priceToWire(triggerPx, szDecimals), tpsl } };
    // limit px for a triggered market order: generous bound in the fill direction
    const limitPx = isBuy ? triggerPx * 1.05 : triggerPx * 0.95;
    const w = ExchangeClient.orderWire(asset, isBuy, limitPx, sz, true, t, szDecimals);
    return this.send({ type: 'order', orders: [w], grouping: 'na' });
  }

  updateLeverage(asset, leverage, isCross = false) {
    return this.send({ type: 'updateLeverage', asset, isCross, leverage });
  }

  cancel(asset, oid) {
    return this.send({ type: 'cancel', cancels: [{ a: asset, o: oid }] });
  }
}
