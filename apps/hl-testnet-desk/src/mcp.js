// MCP (Model Context Protocol) stdio server: lets an AI chat app (Claude Desktop,
// agent apps that support MCP, …) talk to a RUNNING HL Desk over its local HTTP API.
//   HL-Desk.exe --mcp          (or: node src/main.js --mcp)
// stdout is reserved for JSON-RPC messages; diagnostics go to stderr only.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { ROOT } from './runtime.js';

const VERSION = '0.2.0';

function deskUrl() {
  if (process.env.HL_DESK_URL) return process.env.HL_DESK_URL.replace(/\/$/, '');
  let port = process.env.PORT;
  const envFile = path.join(ROOT, '.env');
  if (!port && fs.existsSync(envFile)) {
    const m = fs.readFileSync(envFile, 'utf8').match(/^\s*PORT\s*=\s*(\d+)/m);
    if (m) port = m[1];
  }
  return `http://127.0.0.1:${port || 8787}`;
}
const BASE = deskUrl();

async function call(method, p, body) {
  let res;
  try {
    res = await fetch(BASE + p, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error(`HL Desk is not reachable at ${BASE}. Start HL-Desk.exe first (it must be running).`);
  }
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

export const TOOLS = [
  {
    name: 'get_status',
    description: 'Current HL Desk status: mode (paper/testnet), equity and PnL, open positions, risk parameters, top signal scores per coin, and the latest decision-log lines.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => call('GET', '/api/summary'),
  },
  {
    name: 'recent_trades',
    description: 'Closed trades, most recent last (coin, side, leverage, entry, exit, pnl in USD, exit reason).',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many trades (default 20)' } }, additionalProperties: false },
    run: (a) => call('GET', `/api/trades?limit=${a.limit || 20}`),
  },
  {
    name: 'llm_review_stats',
    description: 'Claude / Grok reviewer statistics: calls, latency, and shadow-tracked results of approved vs vetoed candidates (EDGE > 0 means the reviewer filters well).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => call('GET', '/api/llm'),
  },
  {
    name: 'learn_status',
    description: 'Self-learning status: champion (live) vs challenger signal weights, virtual duel results, last training/validation, history.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => call('GET', '/api/learn'),
  },
  {
    name: 'pause_trading',
    description: 'Stop opening NEW positions. Open positions keep their stops / take-profits.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => call('POST', '/api/pause'),
  },
  {
    name: 'resume_trading',
    description: 'Allow new entries again (also clears a kill-switch halt; a daily-loss-limit halt stays until the next UTC day).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => call('POST', '/api/resume'),
  },
  {
    name: 'close_position',
    description: 'Close one open position at market.',
    inputSchema: { type: 'object', properties: { coin: { type: 'string', description: 'e.g. BTC' } }, required: ['coin'], additionalProperties: false },
    run: (a) => call('POST', `/api/close?coin=${encodeURIComponent(String(a.coin).toUpperCase())}`),
  },
  {
    name: 'kill_switch',
    description: 'EMERGENCY: close ALL bot positions at market and disable new entries. Requires confirm=true. Ask the user to confirm before calling.',
    inputSchema: { type: 'object', properties: { confirm: { type: 'boolean', description: 'Must be true' } }, required: ['confirm'], additionalProperties: false },
    run: (a) => {
      if (a.confirm !== true) throw new Error('kill_switch needs confirm=true');
      return call('POST', '/api/kill');
    },
  },
  {
    name: 'set_params',
    description: 'Change risk parameters until the next restart. entry_threshold 0.1–0.9 (higher = fewer, stronger entries), max_positions 0–5, leverage 1–10 (also capped per coin). Omit fields you do not change.',
    inputSchema: {
      type: 'object',
      properties: {
        entry_threshold: { type: 'number', minimum: 0.1, maximum: 0.9 },
        max_positions: { type: 'integer', minimum: 0, maximum: 5 },
        leverage: { type: 'integer', minimum: 1, maximum: 10 },
      },
      additionalProperties: false,
    },
    run: (a) => call('POST', '/api/params?source=mcp', a),
  },
];

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

export async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null; // notification
  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0', id, result: {
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'hl-desk', version: VERSION },
          instructions: 'Controls a locally running Hyperliquid paper/testnet trading bot (HL Desk). Use get_status first. Confirm with the user before kill_switch or close_position.',
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } };
    }
    if (method === 'tools/call') {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${params?.name}` } };
      try {
        const out = await tool.run(params.arguments || {});
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] } };
      } catch (e) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
  } catch (e) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: e.message } };
  }
}

export function runMcp() {
  process.stderr.write(`[hl-desk mcp] bridging to ${BASE}\n`);
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
    const out = await handle(msg);
    if (out) send(out);
  });
  rl.on('close', () => process.exit(0));
}
