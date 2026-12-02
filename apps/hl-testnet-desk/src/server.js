// HTTP server: dashboard + Server-Sent Events stream + control endpoints.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { exec } from 'node:child_process';
import { authorize, tokenCookie, loginPage, newToken, reachableAddresses } from './auth.js';
import { config } from './config.js';
import { Engine } from './engine.js';
import { IS_SEA, readAsset } from './runtime.js';

const engine = new Engine(config);
const clients = new Set();
const INDEX_CACHED = IS_SEA ? readAsset('index.html') : null; // from source: re-read for live edits

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    const auth = authorize(req, url, config);
    if (!auth.ok) {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(auth.code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(loginPage(auth.reason));
      }
      return json(res, auth.code, { error: auth.reason });
    }
    if (auth.setCookie) {
      // token arrived in the URL: move it into a cookie and drop it from the address bar
      res.writeHead(302, { 'set-cookie': tokenCookie(config.DASHBOARD_TOKEN), location: '/' });
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/api/me') return json(res, 200, { local: auth.local, canControl: auth.canControl });
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(INDEX_CACHED ?? readAsset('index.html'));
    }
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, engine.snapshot());
    if (req.method === 'GET' && url.pathname === '/api/summary') return json(res, 200, engine.summary());
    if (req.method === 'GET' && url.pathname === '/api/trades') {
      const n = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 20));
      return json(res, 200, engine.trades.slice(-n));
    }
    if (req.method === 'GET' && url.pathname === '/api/llm') return json(res, 200, engine.snapshot().llm);
    if (req.method === 'GET' && url.pathname === '/api/learn') return json(res, 200, engine.learner.summary());

    // control endpoints: POST only, same-origin (blocks cross-site form posts)
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      if (!auth.canControl && url.pathname !== '/api/chart') return json(res, 403, { error: 'remote access is view-only (set REMOTE_CONTROL=1 in .env to allow commands)' });
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) return json(res, 403, { error: 'cross-origin' });
      switch (url.pathname) {
        case '/api/pause': engine.pause(); return json(res, 200, { ok: true });
        case '/api/resume': engine.resume(); return json(res, 200, { ok: true });
        case '/api/kill': await engine.kill(); return json(res, 200, { ok: true });
        case '/api/chart': engine.setChart(String(url.searchParams.get('coin') || '').toUpperCase()); return json(res, 200, { ok: true });
        case '/api/learn/train': return json(res, 200, engine.learner.enabled ? engine.learner.train('manual') : { ok: false, error: 'LEARN=off' });
        case '/api/learn/promote': return json(res, 200, engine.learner.promote('manual promote'));
        case '/api/learn/rollback': return json(res, 200, engine.learner.rollback());
        case '/api/params': {
          let body = '';
          for await (const chunk of req) { body += chunk; if (body.length > 10_000) break; }
          let p = {};
          try { p = JSON.parse(body || '{}'); } catch { return json(res, 400, { error: 'invalid JSON' }); }
          return json(res, 200, { ok: true, applied: engine.setParams(p, url.searchParams.get('source') || 'api') });
        }
        case '/api/close': {
          const coin = String(url.searchParams.get('coin') || '').toUpperCase();
          if (!engine.broker.positions(engine.market).some((p) => p.coin === coin)) return json(res, 404, { error: `no open position for ${coin}` });
          await engine.withLock(() => engine.closePosition(coin, 'manual close'));
          return json(res, 200, { ok: true });
        }
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});

setInterval(() => {
  if (!clients.size || !engine.broker) return;
  let data;
  try { data = 'data: ' + JSON.stringify(engine.snapshot()) + '\n\n'; } catch (e) { console.error('snapshot', e); return; }
  for (const c of clients) c.write(data);
}, 1000);

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

async function main() {
  if (config.REMOTE) ensureToken();
  const url = `http://${config.HOST === '0.0.0.0' ? '127.0.0.1' : config.HOST}:${config.PORT}`;
  const autoOpen = config.OPEN_BROWSER === '1' || (config.OPEN_BROWSER === 'auto' && IS_SEA);
  // bind the port first so a second copy fails fast instead of trading twice
  await new Promise((resolve, reject) => {
    server.once('error', (e) => {
      if (e.code === 'EADDRINUSE') {
        if (autoOpen) openBrowser(url);
        reject(new Error(`port ${config.PORT} is already in use — HL Desk is probably already running (${url}). Close the other window or change PORT in .env.`));
      } else reject(e);
    });
    server.listen(config.PORT, config.HOST, resolve);
  });
  await engine.start();
  console.log(`\n  HL desk (${config.MODE.toUpperCase()}, data=${config.DATA_NET}) → ${url}\n  종료: Ctrl+C\n`);
  if (config.REMOTE) printRemoteInfo();
  if (autoOpen) openBrowser(url);
}

function ensureToken() {
  if (config.DASHBOARD_TOKEN) return;
  config.DASHBOARD_TOKEN = newToken();
  const envFile = path.join(config.ROOT, '.env');
  try {
    fs.appendFileSync(envFile, `\n# auto-generated for remote access — keep it secret\nDASHBOARD_TOKEN=${config.DASHBOARD_TOKEN}\n`);
  } catch (e) { console.warn('[remote] could not save token to .env:', e.message); }
}

function printRemoteInfo() {
  const addrs = reachableAddresses();
  console.log('  ── 외부 접속 (REMOTE_ACCESS=1) ─────────────────────────────');
  console.log(`  권한: ${config.REMOTE_CONTROL === '1' ? '조회 + 명령' : '조회 전용 (REMOTE_CONTROL=1 이면 명령 허용)'}`);
  if (!addrs.length) console.log('  네트워크 주소를 찾지 못했습니다.');
  for (const a of addrs) {
    console.log(`  ${a.tailscale ? '[Tailscale · 외부에서]' : '[같은 와이파이]     '} http://${a.address}:${config.PORT}/?token=${config.DASHBOARD_TOKEN}`);
  }
  if (!addrs.some((a) => a.tailscale)) console.log('  (Tailscale 주소 없음 — 밖에서 보려면 PC와 휴대폰에 Tailscale 을 설치하세요)');
  console.log('  위 주소를 휴대폰에서 한 번 열면 토큰이 저장됩니다. 토큰은 남에게 보여주지 마세요.\n');
}

function shutdown() {
  console.log('\nshutting down (open positions keep their exchange stops in testnet mode)…');
  engine.stop();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown); // Windows: console window closed

main().catch((e) => { throw e; }); // handled in main.js
