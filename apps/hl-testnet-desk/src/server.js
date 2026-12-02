// HTTP server: dashboard + Server-Sent Events stream + control endpoints.
import http from 'node:http';
import { exec } from 'node:child_process';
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

    // control endpoints: POST only, same-origin (blocks cross-site form posts)
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) return json(res, 403, { error: 'cross-origin' });
      switch (url.pathname) {
        case '/api/pause': engine.pause(); return json(res, 200, { ok: true });
        case '/api/resume': engine.resume(); return json(res, 200, { ok: true });
        case '/api/kill': await engine.kill(); return json(res, 200, { ok: true });
        case '/api/chart': engine.setChart(String(url.searchParams.get('coin') || '').toUpperCase()); return json(res, 200, { ok: true });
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
  if (autoOpen) openBrowser(url);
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
