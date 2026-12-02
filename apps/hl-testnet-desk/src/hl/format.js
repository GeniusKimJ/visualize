// Price / size formatting rules for Hyperliquid perps.
// - Size: rounded to szDecimals of the asset.
// - Price: at most 5 significant figures AND at most (6 - szDecimals) decimals.
//   Integer prices are always valid regardless of significant figures.
// - Wire format: decimal string without trailing zeros (mirrors the official
//   python SDK's float_to_wire).

const MAX_DECIMALS_PERP = 6;

export function floatToWire(x) {
  if (!Number.isFinite(x)) throw new Error('floatToWire: non-finite ' + x);
  const rounded = x.toFixed(8);
  if (Math.abs(Number(rounded) - x) >= 1e-12) {
    throw new Error('floatToWire causes rounding: ' + x);
  }
  let s = rounded;
  if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
  if (s === '-0') s = '0';
  return s;
}

function roundTo(x, decimals) {
  const f = Math.pow(10, decimals);
  return Math.round(x * f) / f;
}

export function roundPrice(px, szDecimals) {
  if (!(px > 0)) throw new Error('roundPrice: invalid price ' + px);
  if (px >= 100000) return Math.round(px);
  const sig = Number(px.toPrecision(5));
  const maxDec = Math.max(0, MAX_DECIMALS_PERP - szDecimals);
  return roundTo(sig, maxDec);
}

export function roundSize(sz, szDecimals) {
  // floor so we never exceed the intended notional
  const f = Math.pow(10, szDecimals);
  return Math.floor(sz * f + 1e-9) / f;
}

export function priceToWire(px, szDecimals) {
  return floatToWire(roundPrice(px, szDecimals));
}

export function sizeToWire(sz, szDecimals) {
  return floatToWire(roundSize(sz, szDecimals));
}
