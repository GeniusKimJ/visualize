import { test } from 'node:test';
import assert from 'node:assert/strict';
import { floatToWire, roundPrice, roundSize, priceToWire } from '../src/hl/format.js';
import { actionHash, signL1Action, makeWallet } from '../src/hl/signing.js';
import { ema, atr, aggregate, fundingSignal, liqSignal, computeSignals } from '../src/signals.js';
import { PaperBroker } from '../src/broker/paper.js';

test('floatToWire strips trailing zeros', () => {
  assert.equal(floatToWire(1.5), '1.5');
  assert.equal(floatToWire(100), '100');
  assert.equal(floatToWire(0.00012), '0.00012');
  assert.equal(floatToWire(-0), '0');
  assert.throws(() => floatToWire(1.123456789));
});

test('roundPrice: 5 significant figures and 6-szDecimals decimals', () => {
  assert.equal(roundPrice(59764.37, 5), 59764);       // BTC szDecimals 5 -> max 1 decimal, 5 sig
  assert.equal(roundPrice(1658.234, 4), 1658.2);       // ETH
  assert.equal(roundPrice(0.0587193, 0), 0.058719);    // DOGE: 6 decimals, 5 sig
  assert.equal(roundPrice(123456.7, 5), 123457);       // integers always allowed
  assert.equal(priceToWire(43.09712, 2), '43.097');
});

test('roundSize floors to szDecimals', () => {
  assert.equal(roundSize(0.0100499, 5), 0.01004);
  assert.equal(roundSize(13.929, 2), 13.92);
  assert.equal(roundSize(1999.9, 0), 1999);
});

test('actionHash is deterministic and nonce-sensitive', () => {
  const a = { type: 'order', orders: [{ a: 0, b: true, p: '100', s: '1', r: false, t: { limit: { tif: 'Ioc' } } }], grouping: 'na' };
  assert.equal(actionHash(a, null, 1), actionHash(a, null, 1));
  assert.notEqual(actionHash(a, null, 1), actionHash(a, null, 2));
});

test('mainnet signing is refused', async () => {
  const w = makeWallet('0x' + '11'.repeat(32));
  await assert.rejects(() => signL1Action(w, { type: 'noop' }, null, 1, true));
});

test('indicators', () => {
  assert.deepEqual(ema([1, 1, 1], 3), [1, 1, 1]);
  const c = Array.from({ length: 20 }, (_, i) => ({ t: i * 60_000, o: 10, h: 11, l: 9, c: 10, v: 1 }));
  assert.equal(atr(c, 14), 2);
  assert.equal(aggregate(c, 5).length, 4);
});

test('funding signal is contrarian', () => {
  assert.ok(fundingSignal(0.0003).v < -0.9);   // longs crowded -> short bias
  assert.ok(fundingSignal(-0.0002).v > 0.9);   // shorts crowded -> long bias
  assert.ok(Math.abs(fundingSignal(0.0000125).v) < 1e-9);
});

test('liq signal detects sweep-and-reclaim of the low', () => {
  const c = Array.from({ length: 60 }, (_, i) => ({ t: i, o: 100, h: 101, l: 99, c: 100, v: 1 }));
  c.push({ t: 61, o: 100, h: 100, l: 98, c: 99.5, v: 1 });
  assert.equal(liqSignal(c).v, 0.8);
});

test('computeSignals returns bounded score', () => {
  const candles = Array.from({ length: 120 }, (_, i) => ({ t: i * 60_000, o: 100 + i * 0.05, h: 100.3 + i * 0.05, l: 99.8 + i * 0.05, c: 100.1 + i * 0.05, v: 1 }));
  const st = { mid: 106, candles, trades: [{ side: 'B', px: 106, sz: 1, time: 0 }], book: { bids: [[105.9, 5]], asks: [[106.1, 1]] }, funding: 0.0000125, oiHist: [] };
  const r = computeSignals(st, { MIN_ATR_PCT: 0, MAX_ATR_PCT: 1 });
  assert.ok(r.score > 0 && r.score <= 1);
  assert.equal(r.ready, false); // no OI history yet
});

test('paper broker: fees, take profit and stop', async () => {
  const cfg = { PAPER_START_EQUITY: 1000, PAPER_SLIPPAGE: 0, TAKER_FEE: 0.001 };
  const b = new PaperBroker(cfg);
  const market = { state: { X: { mid: 100, funding: 0 } } };
  const r = await b.open({ coin: 'X', side: 'long', size: 10, refPx: 100, sl: 95, tp: 110, lev: 5 });
  assert.ok(r.ok);
  assert.equal(b.balance, 999); // 1000 - 0.1% of $1000
  market.state.X.mid = 111;
  const closed = await b.onTick(market);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].reason, 'take profit');
  // +100 gross at TP 110, minus 1 entry fee, minus 1.1 exit fee
  assert.ok(Math.abs(closed[0].pnl - 97.9) < 1e-9);

  await b.open({ coin: 'X', side: 'short', size: 10, refPx: 100, sl: 105, tp: 90, lev: 5 });
  market.state.X.mid = 106;
  const c2 = await b.onTick(market);
  assert.equal(c2[0].reason, 'stop');
  assert.ok(c2[0].pnl < -50);
});
