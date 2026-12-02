import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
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

// ---------------------------------------------------------------- LLM panel
import http from 'node:http';
import { combineVotes, extractJson, GrokReviewer } from '../src/llm.js';
import { ShadowBook } from '../src/shadow.js';

test('combineVotes rules', () => {
  const v = (name, decision) => ({ name, decision });
  const both = [v('claude', 'approve'), v('grok', 'veto')];
  assert.equal(combineVotes(both, 'all').decision, 'veto');
  assert.equal(combineVotes(both, 'any').decision, 'approve');
  assert.equal(combineVotes(both, 'majority').decision, 'veto');
  assert.equal(combineVotes(both, 'primary:claude').decision, 'approve');
  assert.equal(combineVotes(both, 'primary:grok').decision, 'veto');
  assert.equal(combineVotes([v('claude', 'approve'), v('grok', 'approve')], 'all').decision, 'approve');
});

test('extractJson tolerates surrounding text', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('sure:\n```json\n{"a":2}\n```'), { a: 2 });
  assert.throws(() => extractJson('nope'));
});

test('shadow book scores approvals vs vetoes', () => {
  const sb = new ShadowBook({ TAKER_FEE: 0, TIME_STOP_MIN: 30 });
  const votes = [{ name: 'claude', decision: 'approve' }, { name: 'grok', decision: 'veto' }];
  sb.add({ coin: 'X', side: 'long', entry: 100, sl: 99, tp: 102, votes, final: 'veto' });
  assert.equal(sb.update(() => 101).length, 0);
  const r = sb.update(() => 102.5);
  assert.equal(r.length, 1);
  assert.equal(r[0].how, 'take profit');
  const s = sb.summary().reviewers;
  assert.equal(s.claude.approve.n, 1);
  assert.ok(Math.abs(s.claude.approve.avgPct - 2) < 1e-9);
  assert.equal(s.grok.veto.n, 1);
  assert.equal(s.combined.veto.n, 1);
});

test('grok reviewer: falls back to json_object when schema form is rejected', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const body = JSON.parse(b);
      seen.push(body.response_format.type);
      assert.equal(req.headers.authorization, 'Bearer k');
      if (body.response_format.type === 'json_schema') { res.writeHead(400); return res.end('{"error":"unsupported"}'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'grok-test', choices: [{ message: { content: '{"decision":"approve","confidence":0.8,"reason":"clean sweep"}' } }] }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const g = new GrokReviewer({ XAI_MODEL: 'grok-test', XAI_API_KEY: 'k', XAI_BASE_URL: `http://127.0.0.1:${srv.address().port}/v1` });
  const out = await g.review({ coin: 'BTC' });
  srv.close();
  assert.deepEqual(seen, ['json_schema', 'json_object']);
  assert.equal(out.decision, 'approve');
  assert.equal(out.model, 'grok-test');
  const out2 = await new GrokReviewer({ XAI_MODEL: 'm', XAI_API_KEY: 'k', XAI_BASE_URL: 'http://127.0.0.1:1/v1' }).review({});
  assert.match(out2.error, /connection error/);
});

// ---------------------------------------------------------------- MCP bridge
test('mcp: initialize, tools/list, tools/call against a fake desk', async () => {
  const desk = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/api/summary') return res.end(JSON.stringify({ mode: 'paper', wallet: { equity: 1000 } }));
    if (req.url.startsWith('/api/params')) { let b = ''; req.on('data', (c) => (b += c)); return req.on('end', () => res.end(JSON.stringify({ ok: true, applied: JSON.parse(b) }))); }
    res.end('{}');
  });
  await new Promise((r) => desk.listen(0, '127.0.0.1', r));
  process.env.HL_DESK_URL = `http://127.0.0.1:${desk.address().port}`;
  const { handle } = await import('../src/mcp.js?' + Date.now());
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.result.serverInfo.name, 'hl-desk');
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.ok(list.result.tools.some((t) => t.name === 'kill_switch'));
  const st = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_status', arguments: {} } });
  assert.equal(JSON.parse(st.result.content[0].text).mode, 'paper');
  const sp = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'set_params', arguments: { entry_threshold: 0.3 } } });
  assert.equal(JSON.parse(sp.result.content[0].text).applied.entry_threshold, 0.3);
  const k = await handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'kill_switch', arguments: { confirm: false } } });
  assert.equal(k.result.isError, true);
  desk.close();
  process.env.HL_DESK_URL = 'http://127.0.0.1:1';
  const down = await handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_status', arguments: {} } });
  assert.match(down.result.content[0].text, /not reachable/);
});

// ---------------------------------------------------------------- remote access auth
import { authorize, isLocal } from '../src/auth.js';

test('auth: local always allowed, remote needs token, view-only by default', () => {
  const req = (ip, headers = {}) => ({ socket: { remoteAddress: ip }, headers });
  const u = (q = '') => new URL('http://x/' + q);
  const cfg = { DASHBOARD_TOKEN: 'secret-token-123', REMOTE_CONTROL: '0' };
  assert.ok(isLocal('::ffff:127.0.0.1'));
  assert.deepEqual(authorize(req('127.0.0.1'), u(), cfg), { ok: true, local: true, canControl: true });
  assert.equal(authorize(req('100.101.1.2'), u(), cfg).code, 401);
  const viaQuery = authorize(req('100.101.1.2'), u('?token=secret-token-123'), cfg);
  assert.equal(viaQuery.ok, true); assert.equal(viaQuery.setCookie, true); assert.equal(viaQuery.canControl, false);
  const viaCookie = authorize(req('100.101.1.2', { cookie: 'a=1; hl_token=secret-token-123' }), u(), { ...cfg, REMOTE_CONTROL: '1' });
  assert.equal(viaCookie.canControl, true);
  for (let i = 0; i < 8; i++) authorize(req('10.9.9.9'), u('?token=wrong' + i), cfg);
  assert.equal(authorize(req('10.9.9.9'), u('?token=secret-token-123'), cfg).code, 429);
});

// ---------------------------------------------------------------- self-learning
import { fitLogistic, deriveWeights, evaluate, Learner, KEYS as LK } from '../src/learn.js';
import os from 'node:os';

function synth(n, seed = 1) {
  // ground truth: only momentum (and a bit of flow) predicts direction; the rest is noise
  let a = seed;
  const rnd = () => { a = (a * 1664525 + 1013904223) % 4294967296; return a / 4294967296; };
  const out = [];
  for (let i = 0; i < n; i++) {
    const f = Object.fromEntries(LK.map((k) => [k, rnd() * 2 - 1]));
    const z = 3 * f.momentum + 1 * f.flow + (rnd() - 0.5) * 2;
    out.push({ t: i * 60_000, coin: 'X', f, ret: z > 0 ? 0.002 : -0.002 });
  }
  return out;
}

test('logistic regression recovers the informative signal', () => {
  const d = synth(2000);
  const { w } = fitLogistic(d.map((s) => LK.map((k) => s.f[k])), d.map((s) => (s.ret > 0 ? 1 : 0)));
  const byK = Object.fromEntries(LK.map((k, i) => [k, w[i]]));
  assert.ok(byK.momentum > byK.flow && byK.flow > Math.abs(byK.funding) && byK.flow > Math.abs(byK.oi));
});

test('deriveWeights: bounded, step-capped, sums to 1', () => {
  const prev = { momentum: 0.3, flow: 0.25, funding: 0.1, oi: 0.15, liq: 0.2 };
  const w = deriveWeights([5, 1, -1, -1, -1], prev, { maxStep: 0.05, maxW: 0.5 });
  const sum = LK.reduce((a, k) => a + w[k], 0);
  assert.ok(Math.abs(sum - 1) < 1e-3);
  for (const k of LK) { assert.ok(w[k] >= 0 && w[k] <= 0.5); assert.ok(Math.abs(w[k] - prev[k]) <= 0.05 + 1e-4, `${k} moved ${w[k] - prev[k]}`); }
  const capped = deriveWeights([100, 0, 0, 0, 0], { momentum: 0.5, flow: 0.125, funding: 0.125, oi: 0.125, liq: 0.125 }, { maxStep: 1, maxW: 0.5 });
  assert.ok(capped.momentum <= 0.5 + 1e-4);
  assert.ok(w.momentum > prev.momentum && w.funding < prev.funding);
});

test('learner: trains a challenger from data, promotes and rolls back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'learn-'));
  const cfg = { ROOT: dir, MODE: 'paper', LEARN: 'shadow', LEARN_MIN_SAMPLES: 300, LEARN_MAX_STEP: 0.05, LEARN_MAX_WEIGHT: 0.5, LEARN_WINDOW_DAYS: 7, LEARN_EVERY_H: 24, LEARN_MIN_TRADES: 50, TAKER_FEE: 0.00045, TIME_STOP_MIN: 30 };
  const logs = [];
  const L = new Learner(cfg, (...a) => logs.push(a.join(' ')));
  const before = { ...L.champion };
  L.samples = synth(1500, 7);
  const r = L.train('test');
  assert.equal(r.ok, true);
  assert.equal(r.adopted, true, 'momentum-heavy candidate should beat hand weights on validation');
  assert.ok(L.challenger.momentum > before.momentum);
  assert.ok(evaluate(L.challenger, L.samples).avgRetPct > evaluate(before, L.samples).avgRetPct);
  assert.equal(L.promote().ok, true);
  assert.deepEqual(L.champion, L.history.at(-1).weights);
  assert.equal(L.rollback().ok, true);
  assert.deepEqual(L.champion, before);
  // persisted and reloaded
  const L2 = new Learner(cfg, () => {});
  assert.deepEqual(L2.champion, before);
  fs.rmSync(dir, { recursive: true, force: true });
});
