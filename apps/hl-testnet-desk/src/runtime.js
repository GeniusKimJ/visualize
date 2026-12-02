// Runtime paths: works both from source (node src/main.js) and as a
// single executable (HL-Desk.exe), where .env and data/ live next to the exe
// and the dashboard HTML is embedded as an asset.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSea, getAsset } from 'node:sea';

export const IS_SEA = isSea();

export const ROOT = IS_SEA
  ? path.dirname(process.execPath)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SOURCE_PATHS = { 'index.html': 'public/index.html', '.env.example': '.env.example' };

export function readAsset(name) {
  if (IS_SEA) return getAsset(name, 'utf8');
  return fs.readFileSync(path.join(ROOT, SOURCE_PATHS[name] || name), 'utf8');
}
