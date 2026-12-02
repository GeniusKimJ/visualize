// HTTP server: dashboard + Server-Sent Events stream + control endpoints.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { Engine } from './engine.js';

const engine = new Engine(config);
const clients = new Set();
const INDEX = path.join(config.ROOT, 'public', 'index.html');

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return fs.createReadStream(INDEX).pipe(res);
    }
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, engine.snapshot());

    // control endpoints: POST only, same-origin (blocks cross-site form posts)
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) return json(res, 403, { error: 'cross-origin' });
      switch (url.pathname) {
        case '/api/pause': engine.pause(); return json(res, 200, { ok: true });
        case '/api/resume': engine.resume(); return json(res, 200, { ok: true });
        case '/api/kill': await engine.kill(); return json(res, 200, { ok: true });
        case '/api/chart': engine.setChart(String(url.searchParams.get('coin') || '').toUpperCase()); return json(res, 200, { ok: true });
        case '/api/close': {
          const coin = String(url.searchParams.get('coin') || '').toUpperCase();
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

async function main() {
  await engine.start();
  server.listen(config.PORT, config.HOST, () => {
    console.log(`\n  HL desk (${config.MODE.toUpperCase()}, data=${config.DATA_NET}) → http://${config.HOST}:${config.PORT}\n`);
  });
}

function shutdown() {
  console.log('\nshutting down (open positions keep their exchange stops in testnet mode)…');
  engine.stop();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((e) => { console.error('fatal:', e.message); process.exit(1); });
