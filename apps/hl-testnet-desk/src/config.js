// Runtime configuration (env vars / .env file).
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, IS_SEA, readAsset } from './runtime.js';

const envFile = path.join(ROOT, '.env');
if (IS_SEA && !fs.existsSync(envFile)) {
  // first run of the .exe: drop a default .env next to it for the user to edit
  try {
    fs.writeFileSync(envFile, readAsset('.env.example'));
    console.log(`[config] created ${envFile} with default settings (paper mode)`);
  } catch (e) { console.warn('[config] could not create .env:', e.message); }
}
if (fs.existsSync(envFile)) {
  try { process.loadEnvFile(envFile); } catch (e) { console.warn('[config] .env load failed:', e.message); }
}

const env = process.env;
const num = (k, d) => (env[k] !== undefined && env[k] !== '' ? Number(env[k]) : d);
const str = (k, d) => (env[k] !== undefined && env[k] !== '' ? env[k] : d);

const LEVERAGE_HARD_CAP = 10;

const MODE = str('MODE', 'paper').toLowerCase();
if (!['paper', 'testnet'].includes(MODE)) {
  throw new Error(`MODE must be "paper" or "testnet" (got "${MODE}"). Mainnet trading is not supported.`);
}

// Live testnet orders must be priced off the testnet book.
const DATA_NET = MODE === 'testnet' ? 'testnet' : str('DATA_NET', 'mainnet').toLowerCase();

const leverage = num('LEVERAGE', 3);
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];
const REMOTE_ACCESS = str('REMOTE_ACCESS', '0') === '1';

export const config = {
  ROOT,
  MODE,
  DATA_NET,
  // remote (phone) access: REMOTE_ACCESS=1 listens on all interfaces and requires DASHBOARD_TOKEN
  REMOTE: REMOTE_ACCESS || !LOOPBACK.includes(str('HOST', '127.0.0.1')),
  HOST: REMOTE_ACCESS && LOOPBACK.includes(str('HOST', '127.0.0.1')) ? '0.0.0.0' : str('HOST', '127.0.0.1'),
  DASHBOARD_TOKEN: str('DASHBOARD_TOKEN', ''),
  REMOTE_CONTROL: str('REMOTE_CONTROL', '0'),     // 1 = remote clients may pause / close / kill
  PORT: num('PORT', 8787),
  OPEN_BROWSER: str('OPEN_BROWSER', 'auto'),    // auto (exe only) | 1 | 0

  COINS: str('COINS', 'BTC,ETH,SOL,BNB,DOGE,HYPE,LTC,NEAR,UNI').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),

  // account (testnet mode only)
  HL_ACCOUNT_ADDRESS: str('HL_ACCOUNT_ADDRESS', ''),
  HL_API_PRIVATE_KEY: str('HL_API_PRIVATE_KEY', ''),

  // paper
  PAPER_START_EQUITY: num('PAPER_START_EQUITY', 1000),
  PAPER_SLIPPAGE: num('PAPER_SLIPPAGE', 0.0005),
  TAKER_FEE: num('TAKER_FEE', 0.00045),

  // risk
  LEVERAGE: Math.min(Math.max(1, Math.floor(leverage)), LEVERAGE_HARD_CAP),
  LEVERAGE_HARD_CAP,
  ALLOC_PCT: num('ALLOC_PCT', 0.2),            // margin per trade as fraction of equity
  MAX_POSITIONS: num('MAX_POSITIONS', 2),
  ENTRY_THRESHOLD: num('ENTRY_THRESHOLD', 0.35),
  SL_ATR: num('SL_ATR', 1.2),                   // stop distance in 5m-ATR units
  TP_ATR: num('TP_ATR', 2.0),
  MIN_STOP_PCT: num('MIN_STOP_PCT', 0.0025),
  TIME_STOP_MIN: num('TIME_STOP_MIN', 30),
  COOLDOWN_SEC: num('COOLDOWN_SEC', 180),
  DAILY_LOSS_LIMIT_PCT: num('DAILY_LOSS_LIMIT_PCT', 5),
  MIN_ATR_PCT: num('MIN_ATR_PCT', 0.0008),      // 5m ATR as fraction of price
  MAX_ATR_PCT: num('MAX_ATR_PCT', 0.02),
  ORDER_SLIPPAGE: num('ORDER_SLIPPAGE', 0.01),

  // self-learning (champion / challenger)
  LEARN: str('LEARN', 'shadow').toLowerCase(),          // off | shadow (human promotes) | auto
  LEARN_SAMPLE_SEC: num('LEARN_SAMPLE_SEC', 120),
  LEARN_HORIZON_MIN: num('LEARN_HORIZON_MIN', 15),
  LEARN_WINDOW_DAYS: num('LEARN_WINDOW_DAYS', 7),
  LEARN_EVERY_H: num('LEARN_EVERY_H', 24),
  LEARN_MIN_SAMPLES: num('LEARN_MIN_SAMPLES', 500),
  LEARN_MIN_TRADES: num('LEARN_MIN_TRADES', 50),
  LEARN_MAX_STEP: num('LEARN_MAX_STEP', 0.05),
  LEARN_MAX_WEIGHT: num('LEARN_MAX_WEIGHT', 0.5),

  // optional LLM review layer
  LLM_ENABLED: str('LLM_ENABLED', 'auto'),      // auto | 0
  LLM_PROVIDERS: str('LLM_PROVIDERS', 'auto').toLowerCase(), // auto | claude | grok | claude,grok
  LLM_COMBINE: str('LLM_COMBINE', 'all').toLowerCase(),      // all | any | majority | primary:claude | primary:grok
  ANTHROPIC_API_KEY: str('ANTHROPIC_API_KEY', ''),
  CLAUDE_MODEL: str('CLAUDE_MODEL', str('LLM_MODEL', 'claude-fable-5-2')),
  LLM_EFFORT: str('LLM_EFFORT', 'low'),
  XAI_API_KEY: str('XAI_API_KEY', ''),
  XAI_MODEL: str('XAI_MODEL', 'grok-4.7'),
  XAI_BASE_URL: str('XAI_BASE_URL', 'https://api.x.ai/v1'),
  LLM_FAIL_POLICY: str('LLM_FAIL_POLICY', 'veto'), // veto | approve  (what to do if the API call fails)
};

if (MODE === 'testnet' && !/^0x[0-9a-fA-F]{64}$/.test(config.HL_API_PRIVATE_KEY)) {
  throw new Error('MODE=testnet requires HL_API_PRIVATE_KEY (0x + 64 hex chars) — the API wallet key from app.hyperliquid-testnet.xyz/API. See README.');
}
if (MODE === 'testnet' && config.HL_ACCOUNT_ADDRESS && !/^0x[0-9a-fA-F]{40}$/.test(config.HL_ACCOUNT_ADDRESS)) {
  throw new Error('HL_ACCOUNT_ADDRESS must be a 0x-prefixed 40-hex-char address.');
}

if (!/^(all|any|majority|primary:(claude|grok))$/.test(config.LLM_COMBINE)) {
  throw new Error('LLM_COMBINE must be all | any | majority | primary:claude | primary:grok');
}

if (config.DASHBOARD_TOKEN && config.DASHBOARD_TOKEN.length < 12) {
  throw new Error('DASHBOARD_TOKEN must be at least 12 characters (or leave it empty to auto-generate one).');
}

if (!['off', 'shadow', 'auto'].includes(config.LEARN)) throw new Error('LEARN must be off | shadow | auto');

if (leverage > LEVERAGE_HARD_CAP) {
  console.warn(`[config] LEVERAGE=${leverage} capped to ${LEVERAGE_HARD_CAP}`);
}
