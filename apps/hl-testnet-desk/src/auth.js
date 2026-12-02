// Access control for remote (non-localhost) dashboard access.
// - Requests from this PC (127.0.0.1 / ::1) are always allowed.
// - Remote requests need DASHBOARD_TOKEN (cookie, ?token=, or Bearer header).
// - Remote clients are view-only unless REMOTE_CONTROL=1.
// - Repeated wrong tokens from one IP are locked out for a while.
import crypto from 'node:crypto';
import os from 'node:os';

const COOKIE = 'hl_token';
const MAX_FAILS = 8;
const LOCK_MS = 10 * 60_000;
const fails = new Map(); // ip -> { n, until }

export function isLocal(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function newToken() { return crypto.randomBytes(18).toString('base64url'); }

function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function cookieToken(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)hl_token=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

/**
 * @returns {{ok:true, local:boolean, canControl:boolean, setCookie?:boolean} | {ok:false, code:number, reason:string}}
 */
export function authorize(req, url, cfg) {
  const ip = req.socket.remoteAddress;
  if (isLocal(ip)) return { ok: true, local: true, canControl: true };

  const f = fails.get(ip);
  if (f && f.until > Date.now()) return { ok: false, code: 429, reason: 'too many wrong tokens — try again in 10 minutes' };

  const expected = cfg.DASHBOARD_TOKEN;
  const fromQuery = url.searchParams.get('token');
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || null;
  const given = fromQuery || bearer || cookieToken(req);

  if (expected && given && safeEq(given, expected)) {
    fails.delete(ip);
    return { ok: true, local: false, canControl: cfg.REMOTE_CONTROL === '1', setCookie: !!fromQuery };
  }
  if (given) {
    const n = (f?.n || 0) + 1;
    fails.set(ip, { n, until: n >= MAX_FAILS ? Date.now() + LOCK_MS : 0 });
  }
  return { ok: false, code: 401, reason: given ? 'wrong token' : 'token required' };
}

export function tokenCookie(token) {
  return `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}`;
}

export function loginPage(reason) {
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>HL Desk · 로그인</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0606;color:#eadbd4;font:14px ui-monospace,Menlo,Consolas,monospace}
form{background:#130a0a;border:1px solid #2b1715;border-radius:8px;padding:24px;width:min(340px,90vw)}
h1{margin:0 0 4px;color:#ff7a3d;font-size:18px}p{color:#8b7470;font-size:12px;margin:0 0 16px}
input{width:100%;box-sizing:border-box;padding:10px;border-radius:4px;border:1px solid #3a1f1c;background:#1a0e0d;color:#eadbd4;font:inherit}
button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:4px;background:#ff7a3d;color:#1a0a05;font:inherit;font-weight:700}
.e{color:#ff4d63;font-size:12px;margin-top:10px}</style></head><body>
<form method="get" action="/"><h1>HL DESK</h1><p>외부 접속 토큰을 입력하세요.<br>(PC 콘솔 창 / .env 의 DASHBOARD_TOKEN)</p>
<input name="token" type="password" autocomplete="current-password" autofocus placeholder="DASHBOARD_TOKEN">
<button type="submit">접속</button>${reason && reason !== 'token required' ? `<div class="e">${reason}</div>` : ''}</form></body></html>`;
}

/** IPv4 addresses a phone could use to reach this PC (Tailscale 100.64.0.0/10 flagged). */
export function reachableAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const [p, q] = a.address.split('.').map(Number);
      const tailscale = p === 100 && q >= 64 && q <= 127;
      out.push({ address: a.address, name, tailscale });
    }
  }
  return out.sort((x, y) => Number(y.tailscale) - Number(x.tailscale));
}
