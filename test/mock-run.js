// Runs all three modes against a fake Ollama server, so the agent logic can be
// checked without a GPU. Usage: npm test
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const orchestrator = require('../src/orchestrator');

let calls = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const b = JSON.parse(body || '{}');
    calls++;
    const sys = b.messages?.[0]?.content || '';
    const last = b.messages[b.messages.length - 1];
    let msg;
    if (b.format) {
      msg = { content: JSON.stringify({ goal: 'test goal', steps: [{ role: 'coder', task: 'write and run hello' }, { role: 'writer', task: 'summarise' }] }) };
    } else if (sys.includes('You are the coder') && last.role === 'user') {
      msg = { content: '', tool_calls: [
        { function: { name: 'write_file', arguments: { path: 'hello.py', content: 'print("hi from agent")' } } },
        { function: { name: 'run_code', arguments: { language: 'python', code: 'print(open("hello.py").read())' } } },
      ] };
    } else if (sys.includes('Critic')) {
      msg = { content: calls > 3 ? 'APPROVED\nLooks good.' : '- add more detail' };
    } else {
      msg = { content: `ok from ${sys.match(/You are the (\w+)/)?.[1] || 'agent'}${last.role === 'tool' ? ' (saw tool result: ' + last.content.slice(0, 40).replace(/\n/g, ' ') + ')' : ''}` };
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    const text = msg.content;
    // stream content in two chunks, tool calls in the last one
    res.write(JSON.stringify({ message: { role: 'assistant', content: text.slice(0, 5) } }) + '\n');
    res.write(JSON.stringify({ message: { role: 'assistant', content: text.slice(5), tool_calls: msg.tool_calls }, done: true }) + '\n');
    res.end();
  });
});

server.listen(0, async () => {
  const port = server.address().port;
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
  const events = [];
  const ctx = {
    settings: { ollamaUrl: `http://127.0.0.1:${port}`, leadModel: 'mock', workspace: ws, enabledTools: {}, maxToolSteps: 4, debaters: 2, debateRounds: 1, reviewRounds: 3 },
    signal: new AbortController().signal,
    emit: (e) => events.push(e),
    requestApproval: async () => true,
  };
  try {
    const t = await orchestrator.run('team', 'say hi', ctx);
    console.log('TEAM final:', t);
    const results = events.filter((e) => e.type === 'tool_result').map((e) => e.result);
    console.log('tool results:', results);
    if (!results.some((r) => r.includes('hi from agent'))) throw new Error('code did not run');

    // sandbox check
    const tools = require('../src/tools');
    try { tools.safePath(ws, '../etc/passwd'); throw new Error('sandbox failed'); } catch (e) { if (e.message === 'sandbox failed') throw e; console.log('sandbox ok:', e.message); }

    calls = 0;
    console.log('DEBATE final:', await orchestrator.run('debate', 'is it good?', ctx));
    calls = 0;
    console.log('REVIEW final:', await orchestrator.run('review', 'write a poem', ctx));
    console.log('agents started:', events.filter((e) => e.type === 'agent_start').map((e) => e.name).join(', '));
    console.log('\nALL TESTS PASSED');
  } catch (e) {
    console.error('FAILED', e); process.exitCode = 1;
  } finally { server.close(); }
});
