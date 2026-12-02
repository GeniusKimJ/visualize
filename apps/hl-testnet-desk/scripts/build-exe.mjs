// Builds a single executable (Node SEA): dist/HL-Desk-<target>/HL-Desk(.exe)
//   node scripts/build-exe.mjs              -> Windows x64 (default)
//   node scripts/build-exe.mjs linux-x64    -> Linux x64 (local smoke test)
// The SEA blob must be produced by the same Node version as the embedded
// runtime, so the Windows node.exe of *this* Node version is downloaded.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { inject } from 'postject';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv[2] || 'win-x64';
const V = process.version;
const B = path.join(ROOT, 'build');
const OUT = path.join(ROOT, 'dist', `HL-Desk-${target}`);
const exeName = target.startsWith('win') ? 'HL-Desk.exe' : 'HL-Desk';
fs.mkdirSync(B, { recursive: true });
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

console.log(`[1/5] bundling src/main.js (node ${V})`);
await build({
  entryPoints: [path.join(ROOT, 'src/main.js')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: path.join(B, 'bundle.cjs'),
  logOverride: { 'empty-import-meta': 'silent' },
  legalComments: 'none',
});

console.log('[2/5] preparing SEA blob');
const seaCfg = {
  main: path.join(B, 'bundle.cjs'),
  output: path.join(B, 'sea-prep.blob'),
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false, // must be off for cross-platform builds
  assets: {
    'index.html': path.join(ROOT, 'public/index.html'),
    '.env.example': path.join(ROOT, '.env.example'),
  },
};
fs.writeFileSync(path.join(B, 'sea-config.json'), JSON.stringify(seaCfg, null, 2));
execFileSync(process.execPath, ['--experimental-sea-config', path.join(B, 'sea-config.json')], { stdio: 'inherit' });

console.log(`[3/5] getting node runtime for ${target}`);
let runtime;
if (target === `${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`) {
  runtime = process.execPath;
} else if (target === 'win-x64') {
  const cache = path.join(B, 'cache');
  fs.mkdirSync(cache, { recursive: true });
  const name = `node-${V}-win-x64`;
  runtime = path.join(cache, name, 'node.exe');
  if (!fs.existsSync(runtime)) {
    const zip = path.join(cache, name + '.zip');
    const url = `https://nodejs.org/dist/${V}/${name}.zip`;
    console.log('      downloading ' + url);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    if (process.platform === 'win32') execFileSync('tar', ['-xf', zip, '-C', cache, `${name}/node.exe`]);
    else execFileSync('unzip', ['-o', '-q', zip, `${name}/node.exe`, '-d', cache]);
  }
} else {
  throw new Error(`unsupported target ${target} on ${process.platform}-${process.arch}`);
}

console.log('[4/5] injecting blob');
const exe = path.join(OUT, exeName);
fs.copyFileSync(runtime, exe);
fs.chmodSync(exe, 0o755);
await inject(exe, 'NODE_SEA_BLOB', fs.readFileSync(seaCfg.output), {
  sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
});

console.log('[5/5] writing readme');
fs.copyFileSync(path.join(ROOT, 'scripts', 'exe-readme.txt'), path.join(OUT, 'README.txt'));
const mb = (fs.statSync(exe).size / 1048576).toFixed(1);
console.log(`\ndone: ${exe} (${mb} MB)`);
