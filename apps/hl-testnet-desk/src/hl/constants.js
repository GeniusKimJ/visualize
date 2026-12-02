// Hyperliquid endpoints.
// SAFETY: the exchange (order) endpoint is TESTNET ONLY. There is deliberately
// no mainnet exchange URL anywhere in this codebase.
export const TESTNET_API = 'https://api.hyperliquid-testnet.xyz';
export const MAINNET_API = 'https://api.hyperliquid.xyz'; // read-only market data (/info) only

export const EXCHANGE_URL = TESTNET_API + '/exchange';

export function infoUrl(net) {
  return (net === 'mainnet' ? MAINNET_API : TESTNET_API) + '/info';
}
