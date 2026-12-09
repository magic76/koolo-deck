// Invoked INSIDE each real test PTY, inheriting its session ID and isolated hub.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const [tool, rawArgs, rawExpectation] = process.argv.slice(2);
const expectation = rawExpectation ? JSON.parse(rawExpectation) : null;
let requestedAt;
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
    requestedAt = performance.now();
    if (expectation) console.log('DECK_MCP_STARTED_' + expectation.label);
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:tool,arguments:JSON.parse(rawArgs)}}) + '\n');
  } else if (response.id === 2) {
    if (expectation) {
      const elapsed = performance.now() - requestedAt;
      const failed = Boolean(response.error || response.result?.isError);
      const resultText = response.result?.content?.[0]?.text || JSON.stringify(response.error || '');
      let passed = false;
      if (expectation.error) {
        passed = failed && resultText.includes(expectation.error);
      } else if (!failed) {
        const value = JSON.parse(resultText);
        passed = (!expectation.warning || (value.ok === true && typeof value.historyWarning === 'string'))
          && (!expectation.deduplicated || value.deduplicated === true)
          && (!expectation.targetSessionId || (value.ok === true && value.targetSessionId === expectation.targetSessionId))
          && (!expectation.state || value.state === expectation.state)
          && (!expectation.ruleId || value.rule_id === expectation.ruleId)
          && (expectation.delivered == null || value.delivered === expectation.delivered)
          && (!expectation.notDeduplicated || value.deduplicated !== true)
          && (!expectation.absentSummary || (Array.isArray(value.events) && !value.events.some(e => e.summary === expectation.absentSummary)));
      }
      if (expectation.maxMs != null) passed &&= elapsed < expectation.maxMs;
      if (expectation.minMs != null) passed &&= elapsed >= expectation.minMs;
      if (passed) console.log('DECK_EXPECT_PASS_' + expectation.label);
      else {
        console.error('DECK_EXPECT_FAIL_' + expectation.label, Math.round(elapsed), JSON.stringify(response));
        process.exitCode = 1;
      }
    } else if (response.error || response.result?.isError) {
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
