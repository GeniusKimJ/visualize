// Verifies that our EIP-712 / msgpack signing matches what the Hyperliquid
// testnet expects, WITHOUT needing a funded wallet:
// we sign with a throwaway key; the exchange recovers the signer address and
// reports it in the error ("User or API Wallet 0x... does not exist").
// If that address equals our throwaway wallet address, signing is correct.
import { Wallet } from 'ethers';
import { ExchangeClient } from '../src/hl/exchange.js';
import { InfoClient } from '../src/hl/info.js';

const throwaway = Wallet.createRandom();
const ex = new ExchangeClient(throwaway.privateKey);
const info = new InfoClient('testnet');

const [meta, ctxs] = await info.metaAndAssetCtxs();
const asset = meta.universe.findIndex((u) => u.name === 'BTC');
const { szDecimals } = meta.universe[asset];
const mark = Number(ctxs[asset].markPx);

const want = throwaway.address.toLowerCase();
let ok = true;

async function check(label, fn) {
  const res = await fn();
  const msg = JSON.stringify(res);
  const m = msg.match(/0x[0-9a-fA-F]{40}/);
  const got = m ? m[0].toLowerCase() : null;
  const pass = got === want;
  if (!pass) ok = false;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}\n      expected ${want}\n      exchange ${got}\n      raw: ${msg.slice(0, 200)}`);
}

console.log(`throwaway agent: ${throwaway.address}  (BTC asset=${asset}, mark=${mark})`);
await check('order (IOC limit)', () => ex.marketOrder(asset, true, 0.001, mark, szDecimals, 0.01));
await check('order (trigger SL)', () => ex.triggerOrder(asset, false, 0.001, mark * 0.97, 'sl', szDecimals));
await check('updateLeverage', () => ex.updateLeverage(asset, 3, false));
await check('cancel', () => ex.cancel(asset, 123456789));

console.log(ok ? '\nSigning verified against testnet.' : '\nSigning mismatch!');
process.exit(ok ? 0 : 1);
