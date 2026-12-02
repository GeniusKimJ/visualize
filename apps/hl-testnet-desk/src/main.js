// Entry point. Installs fatal-error handlers first so that, when running as a
// double-clicked .exe, the console window stays open long enough to read errors.
import { IS_SEA } from './runtime.js';

process.title = 'HL Desk';

function fatal(err) {
  console.error('\n[fatal] ' + (err && err.message ? err.message : err));
  if (!IS_SEA) process.exit(1);
  console.error('\nEnter 키를 누르면 창이 닫힙니다 / Press Enter to close…');
  process.stdin.resume();
  process.stdin.once('data', () => process.exit(1));
}

process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);

import('./server.js').catch(fatal);
