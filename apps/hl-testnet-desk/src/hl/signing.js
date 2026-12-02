// L1 action signing for Hyperliquid (port of the official python SDK
// `sign_l1_action`): msgpack(action) + nonce + vault flag -> keccak256
// -> EIP-712 "Agent" phantom message signed by the API (agent) wallet.
import { encode } from '@msgpack/msgpack';
import { Wallet, keccak256, getBytes, Signature } from 'ethers';

const DOMAIN = {
  name: 'Exchange',
  version: '1',
  chainId: 1337,
  verifyingContract: '0x0000000000000000000000000000000000000000',
};

const AGENT_TYPES = {
  Agent: [
    { name: 'source', type: 'string' },
    { name: 'connectionId', type: 'bytes32' },
  ],
};

export function actionHash(action, vaultAddress, nonce) {
  const packed = encode(action);
  const extra = vaultAddress ? 1 + 20 : 1;
  const buf = new Uint8Array(packed.length + 8 + extra);
  buf.set(packed, 0);
  const view = new DataView(buf.buffer);
  view.setBigUint64(packed.length, BigInt(nonce), false);
  let off = packed.length + 8;
  if (vaultAddress) {
    buf[off++] = 1;
    buf.set(getBytes(vaultAddress), off);
  } else {
    buf[off] = 0;
  }
  return keccak256(buf);
}

export async function signL1Action(wallet, action, vaultAddress, nonce, isMainnet) {
  if (isMainnet) {
    // Hard guard: this project never signs mainnet actions.
    throw new Error('Mainnet signing is disabled in this project.');
  }
  const connectionId = actionHash(action, vaultAddress, nonce);
  const phantomAgent = { source: isMainnet ? 'a' : 'b', connectionId };
  const sigHex = await wallet.signTypedData(DOMAIN, AGENT_TYPES, phantomAgent);
  const sig = Signature.from(sigHex);
  return { r: sig.r, s: sig.s, v: sig.v };
}

export function makeWallet(privateKey) {
  return new Wallet(privateKey);
}
