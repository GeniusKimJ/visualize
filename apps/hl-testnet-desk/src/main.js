// Entry point.
//   (no args)  run the trading desk + dashboard
//   --mcp      run as an MCP stdio server that controls an already-running desk
import { IS_SEA } from './runtime.js';

const MCP = process.argv.includes('--mcp');

if (MCP) {
  // stdout belongs to the MCP protocol: never print anything else there
  import('./mcp.js').then((m) => m.runMcp()).catch((e) => { process.stderr.write(String(e) + '\n'); process.exit(1); });
} else {
  process.title = 'HL Desk';

  // Install fatal-error handlers first so that, when running as a double-clicked
  // .exe, the console window stays open long enough to read errors.
  const fatal = (err) => {
    console.error('\n[fatal] ' + (err && err.message ? err.message : err));
    if (!IS_SEA) process.exit(1);
    console.error('\nEnter 키를 누르면 창이 닫힙니다 / Press Enter to close…');
    process.stdin.resume();
    process.stdin.once('data', () => process.exit(1));
  };
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', fatal);

  import('./server.js').catch(fatal);
}
