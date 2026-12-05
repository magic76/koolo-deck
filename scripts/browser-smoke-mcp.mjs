// Invoked INSIDE each real test PTY, inheriting its session ID and isolated hub.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const [tool, rawArgs] = process.argv.slice(2);
if (process.env.CREW_DECK_BROWSER_TEST !== '1'
    || process.env.CREW_DECK_PORT !== '18318'
    || process.env.CREW_DECK_WS_URL !== 'ws://127.0.0.1:18318'
    || !process.env.CREW_DECK_SESSION_ID) {
  throw new Error('Expected an isolated test PTY');
}
const child = spawn('mcp_proxy', [], { stdio: ['pipe', 'pipe', 'pipe'] });
const timer = setTimeout(() => { console.error('DECK_MCP_TIMEOUT'); child.kill(); process.exitCode = 1; }, 55000);
const lines = createInterface({ input: child.stdout });
child.stderr.on('data', chunk => process.stderr.write(chunk));
child.on('error', error => { console.error(error); clearTimeout(timer); process.exitCode = 1; });
child.on('exit', code => { clearTimeout(timer); if (code !== 0) process.exitCode = 1; });
lines.on('line', line => {
  const response = JSON.parse(line);
  if (response.id === 1) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:tool,arguments:JSON.parse(rawArgs)}}) + '\n');
  } else if (response.id === 2) {
    if (response.error || response.result?.isError) {
      console.error('DECK_MCP_ERROR', JSON.stringify(response));
      process.exitCode = 1;
    } else {
      console.log('DECK_MCP_RESULT', JSON.stringify(response.result));
      console.log('DECK_MCP_OK_' + tool.toUpperCase());
    }
    child.stdin.end();
  }
});
child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'deck-smoke',version:'1'}}}) + '\n');
