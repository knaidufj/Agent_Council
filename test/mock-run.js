// Runs every mode and the brain against a fake Ollama server, so the logic can
// be checked without a GPU. Usage: npm test
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const orchestrator = require('../src/orchestrator');
const { Brain } = require('../src/brain');
const { Router } = require('../src/providers/router');

// Fake embeddings: the set of meaningful words hashed into 256 numbers, so text sharing words gets similar vectors.
const { tokens } = require('../src/brain/embed');
function fakeEmbed(text) {
  const v = new Array(256).fill(0);
  for (const w of new Set(tokens(text.replace(/^search_(query|document): /, '')))) {
    let h = 0; for (const c of w) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % 256] = 1;
  }
  return v;
}

// ---- fake Claude API: streams a thinking block + a tool call, then insists the thinking block is sent back ----
const claudeLog = [];
function claudeMock(req, b, res) {
  if (req.headers['x-api-key'] !== 'test-key' || !req.headers['anthropic-version']) { res.writeHead(401); return res.end('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'); }
  if (req.url.endsWith('/models?limit=100')) { res.writeHead(200); return res.end(JSON.stringify({ data: [{ id: 'claude-opus-5-5' }, { id: 'claude-haiku-5-5' }] })); }
  claudeLog.push(b);
  const lastUser = b.messages[b.messages.length - 1];
  const hasToolResult = lastUser.content.some((c) => c.type === 'tool_result');
  if (hasToolResult) {
    const prev = b.messages[b.messages.length - 2];
    const th = prev.content.find((c) => c.type === 'thinking');
    if (!th || th.signature !== 'sig123' || !prev.content.some((c) => c.type === 'tool_use' && c.id === 'toolu_1')) {
      res.writeHead(400); return res.end('{"type":"error","error":{"type":"invalid_request_error","message":"thinking block missing"}}');
    }
  }
  if ('temperature' in b) { res.writeHead(400); return res.end('{"type":"error","error":{"type":"invalid_request_error","message":"temperature not allowed"}}'); }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const ev = (o) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
  ev({ type: 'message_start', message: { usage: { input_tokens: 1000, output_tokens: 1 } } });
  const wantsTool = !hasToolResult && (b.tools || []).some((t) => t.name === 'list_files') && /Expert/.test(b.system || '');
  let i = 0;
  ev({ type: 'content_block_start', index: i, content_block: { type: 'thinking', thinking: '' } });
  ev({ type: 'content_block_delta', index: i, delta: { type: 'thinking_delta', thinking: 'Let me check the files.' } });
  ev({ type: 'content_block_delta', index: i, delta: { type: 'signature_delta', signature: 'sig123' } });
  ev({ type: 'content_block_stop', index: i++ });
  if (wantsTool) {
    ev({ type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: 'toolu_1', name: 'list_files', input: {} } });
    ev({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: '{"pa' } });
    ev({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: 'th":"."}' } });
    ev({ type: 'content_block_stop', index: i++ });
  } else {
    const txt = b.system && /JSON object/.test(b.system) ? '{"memories":[]}' : (hasToolResult ? 'Claude finished after reading the files.' : 'Claude says hello.');
    ev({ type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
    ev({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: txt } });
    ev({ type: 'content_block_stop', index: i++ });
  }
  ev({ type: 'message_delta', delta: { stop_reason: wantsTool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 500 } });
  ev({ type: 'message_stop' });
  res.end();
}

let calls = 0;
let cloudDown = false;          // when true every cloud service fails
const served = { busy: 0, good: 0, local: 0 };
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const b = JSON.parse(body || '{}');
    if (req.url === '/api/embed') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ embeddings: b.input.map(fakeEmbed) }));
    }
    if (req.url.startsWith('/claude/')) return claudeMock(req, b, res);
    const isOpenAI = req.url.includes('/chat/completions');
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'cloud-small-8b' }, { id: 'cloud-big-70b' }, { id: 'text-embed-1' }] }));
    }
    if (req.url.startsWith('/busy/')) {
      served.busy++;
      res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': '30' });
      return res.end('{"error":{"message":"Rate limit reached for requests per minute"}}');
    }
    if (isOpenAI && cloudDown) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      return res.end('{"error":{"message":"You exceeded your daily quota (RPD)"}}');
    }
    if (req.url.startsWith('/good/')) served.good++; else served.local++;
    calls++;
    const sys = b.messages?.[0]?.content || '';
    const last = b.messages[b.messages.length - 1];
    const userText = b.messages.find((m) => m.role === 'user')?.content || '';
    let msg;
    if (sys.includes('front-desk Assistant') && last.role === 'user') {
      const m = userText.match(/HARD:(\w+)/);
      msg = m ? { content: '', tool_calls: [{ function: { name: 'escalate', arguments: { mode: m[1], reason: `needs ${m[1]}` } } }] }
        : { content: 'easy answer from the Assistant' };
    } else if (sys.includes('Memory Keeper')) {
      msg = { content: JSON.stringify({ memories: [{ text: 'Kartik prefers prices in FJD.', type: 'preference' }, { text: 'Main fries supplier is in Christchurch.', type: 'fact' }] }) };
    } else if (sys.includes('You are the Coach')) {
      msg = { content: JSON.stringify({ lessons: ['Always include freight and duty in landed cost.'] }) };
    } else if (b.format || b.response_format) {
      msg = { content: JSON.stringify({ goal: 'test goal', steps: [{ role: 'coder', task: 'write and run hello' }, { role: 'researcher', task: 'check the knowledge base' }] }) };
    } else if (sys.includes('You are the coder') && last.role === 'user') {
      msg = { content: '', tool_calls: [
        { function: { name: 'write_file', arguments: { path: 'hello.py', content: 'print("hi from agent")' } } },
        { function: { name: 'run_code', arguments: { language: 'python', code: 'print(open("hello.py").read())' } } },
        { function: { name: 'remember', arguments: { text: 'The workspace has a hello.py test script.', type: 'fact' } } },
      ] };
    } else if (sys.includes('You are the researcher') && last.role === 'user') {
      msg = { content: '', tool_calls: [
        { function: { name: 'search_knowledge', arguments: { query: 'lamb freight Lautoka' } } },
        { function: { name: 'recall', arguments: { query: 'fries supplier' } } },
      ] };
    } else if (sys.includes('You are the Critic')) {
      msg = { content: calls > 3 ? 'APPROVED\nLooks good.' : '- add more detail' };
    } else {
      msg = { content: `ok from ${sys.match(/You are the (\w+)/)?.[1] || 'agent'}${last.role === 'tool' ? ' (saw tool result: ' + last.content.slice(0, 40).replace(/\n/g, ' ') + ')' : ''}` };
    }
    const text = msg.content;
    if (isOpenAI) {
      // OpenAI-style server-sent events, with tool-call arguments split across chunks like real services do.
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (delta) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
      if (text) { send({ content: text.slice(0, 5) }); send({ content: text.slice(5) }); }
      (msg.tool_calls || []).forEach((c, i) => {
        const a = JSON.stringify(c.function.arguments);
        send({ tool_calls: [{ index: i, id: `call_${i}`, type: 'function', function: { name: c.function.name, arguments: a.slice(0, 7) } }] });
        send({ tool_calls: [{ index: i, function: { arguments: a.slice(7) } }] });
      });
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(JSON.stringify({ message: { role: 'assistant', content: text.slice(0, 5) } }) + '\n');
    res.write(JSON.stringify({ message: { role: 'assistant', content: text.slice(5), tool_calls: msg.tool_calls }, done: true }) + '\n');
    res.end();
  });
});

server.listen(0, async () => {
  const port = server.address().port;
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-'));
  const base = `http://127.0.0.1:${port}`;
  const settings = {
    ollamaUrl: base, leadModel: 'local-power-8b', workerModel: 'local-fast-4b', embedModel: 'nomic-embed-text', workspace: ws,
    enabledTools: {}, maxToolSteps: 4, debaters: 2, debateRounds: 1, reviewRounds: 3,
    providers: [
      { id: 'busy', preset: 'custom', name: 'BusyCloud', baseUrl: `${base}/busy/v1`, enabled: true, fastModel: 'cloud-small-8b', powerModel: 'cloud-big-70b' },
      { id: 'good', preset: 'groq', name: 'GoodCloud', baseUrl: `${base}/good/v1`, enabled: true, fastModel: 'cloud-small-8b', powerModel: 'cloud-big-70b' },
      { id: 'nokey', preset: 'nvidia', name: 'NoKeyCloud', baseUrl: `${base}/x/v1`, enabled: true, fastModel: 'a', powerModel: 'b' },
    ],
  };
  const router = new Router(() => settings, (id) => (id === 'nokey' ? '' : 'test-key'));
  const brain = new Brain(brainDir, () => settings);
  brain.router = router;
  const events = [];
  const ctx = (extra = {}) => ({ brain, router, settings: { ...settings }, signal: new AbortController().signal, emit: (e) => events.push(e), requestApproval: async () => true, ...extra });

  try {
    // --- knowledge base ---
    const doc = path.join(ws, 'freight-rates.md');
    fs.writeFileSync(doc, '# Freight rates 2026\n\nLamb from Auckland to Lautoka: FJD 4,200 per 20ft reefer container, 6 days.\n\n' +
      'Fries from Christchurch to Suva: FJD 3,900 per 20ft reefer, 8 days.\n\n' + 'Lorem ipsum filler. '.repeat(200));
    const added = await brain.addDocument(doc);
    assert(added.chunks >= 2 && added.embedded, 'document should be chunked and embedded');
    const hits = await brain.searchKnowledge('lamb freight Lautoka');
    assert(hits.length && /Lautoka/.test(hits[0].text), 'search should find the lamb rate');
    console.log('✓ knowledge base: indexed', added.chunks, 'parts; top hit:', hits[0].text.split('\n').find((l) => /Lamb/.test(l)));

    // --- memory: add, dedupe, recall ---
    await brain.addMemory('Our lamb supplier is in Auckland.', 'fact', 'you');
    const dup = await brain.addMemory('Our lamb supplier is in Auckland.', 'fact', 'you');
    assert(dup.updated, 'identical memory should update, not duplicate');
    assert((await brain.recall('who supplies lamb'))[0].text.includes('Auckland'));
    console.log('✓ memory: add, de-duplicate, recall');

    // --- team mode with brain tools ---
    events.length = 0;
    const t = await orchestrator.run('team', 'lamb freight to Lautoka, and say hi', ctx());
    console.log('  models used:', [...new Set(events.filter((e) => e.type === 'agent_model').map((e) => `${e.provider}:${e.model}`))].join(', '));
    const results = events.filter((e) => e.type === 'tool_result').map((e) => `${e.tool}: ${e.result.slice(0, 60).replace(/\n/g, ' ')}`);
    console.log('✓ team mode final:', t); results.forEach((r) => console.log('    tool', r));
    assert(results.some((r) => r.includes('hi from agent')), 'code should run');
    assert(results.some((r) => r.startsWith('search_knowledge') && r.includes('freight-rates.md')), 'agent should search knowledge');
    assert(results.some((r) => r.startsWith('remember: Saved')), 'agent should save memory');
    assert(events.some((e) => e.type === 'brain_context'), 'brain context should be shown: ' + JSON.stringify(events.filter((e) => e.type === 'notice')));

    // --- routing order and fail-over ---
    const order = (need) => router.order(need).map((e) => `${e.providerName}:${e.model}`);
    console.log('✓ power order:', order('power').join(' → '));
    console.log('✓ fast order: ', order('fast').join(' → '));
    assert.deepStrictEqual(order('power').slice(0, 2), ['BusyCloud:cloud-big-70b', 'GoodCloud:cloud-big-70b']);
    assert(order('power').at(-1).startsWith('This PC'), 'this PC comes last');
    assert(!order('fast').some((x) => x.startsWith('NoKeyCloud')), 'services without a key are skipped');
    const models = events.filter((e) => e.type === 'agent_model');
    const sw = models.find((e) => e.after === 'Rate limited');
    assert(sw && sw.provider === 'GoodCloud', 'should switch from the rate-limited service to the next one');
    assert(served.busy === 1, `rate-limited service should be skipped while cooling down (hit ${served.busy}x)`);
    console.log(`✓ fail-over: BusyCloud rate-limited → switched to GoodCloud; BusyCloud hit only ${served.busy}x then skipped while cooling down`);

    // --- auto: easy task handled by the Assistant itself on a fast model ---
    events.length = 0;
    const easy = await orchestrator.run('auto', 'what is 2+2', ctx());
    const r1 = events.find((e) => e.type === 'route');
    assert(r1.mode === 'self' && easy.includes('easy answer'));
    assert(events.find((e) => e.type === 'agent_start').tier === 'fast');
    console.log('✓ auto easy task → Assistant answered itself:', easy, `(${events.find((e) => e.type === 'agent_model').model})`);

    // --- auto: hard tasks escalate to the strongest models ---
    for (const m of ['deep', 'team', 'debate', 'review']) {
      calls = 0; events.length = 0;
      const c = ctx();
      const out = await orchestrator.run('auto', `HARD:${m} analyse our import costs`, c);
      const route = events.find((e) => e.type === 'route');
      assert(route.mode === m && c.chosenMode === m, `should escalate to ${m}`);
      const later = events.filter((e) => e.type === 'agent_start').slice(1);
      assert(later.every((e) => e.tier === 'power'), 'escalated agents use the power tier');
      const usedModels = new Set(events.filter((e) => e.type === 'agent_model').slice(1).map((e) => e.model));
      assert(usedModels.has('cloud-big-70b') && !usedModels.has('cloud-small-8b'), 'escalated agents use the strongest model');
      console.log(`✓ auto hard task → escalated to ${m}:`, out.slice(0, 40), '| agents:', events.filter((e) => e.type === 'agent_start').map((e) => e.name).join(', '));
    }

    // --- all cloud exhausted → this PC ---
    cloudDown = true; router.resetCooldowns(); events.length = 0;
    const before = served.local;
    await orchestrator.run('direct', 'hello', ctx());
    const picks = events.filter((e) => e.type === 'agent_model');
    assert(picks.at(-1).kind === 'local' && served.local > before, 'should fall back to this PC');
    console.log('✓ every cloud service exhausted → fell back to this PC:', picks.map((p) => `${p.provider}${p.after ? ` (${p.after})` : ''}`).join(' → '));
    console.log('  status:', router.status().map((r) => `${r.name}=${r.state}`).join(', '));
    cloudDown = false; router.resetCooldowns();

    // --- private mode never touches the cloud ---
    events.length = 0;
    const g0 = served.good;
    await orchestrator.run('direct', 'private question', ctx({ localOnly: true }));
    assert(served.good === g0 && events.filter((e) => e.type === 'agent_model').every((e) => e.kind === 'local'));
    console.log('✓ private mode stayed on this PC');

    // --- Claude: leads hard tasks, keeps its thinking blocks during tool use, tracks spend, stops at the cap ---
    settings.providers.push({ id: 'claude', preset: 'anthropic', name: 'Claude', baseUrl: `${base}/claude/v1`, enabled: true,
      fastModel: 'claude-haiku-5-5', powerModel: 'claude-opus-5-5', fastPower: 7, powerPower: 10, dailyBudget: 2 });
    router.resetCooldowns();
    assert.strictEqual(router.order('power')[0].model, 'claude-opus-5-5', 'Claude Opus leads hard tasks');
    assert(router.order('fast')[0].providerName !== 'Claude', 'easy tasks use the free services first');
    console.log('✓ Claude leads hard tasks:', router.order('power').slice(0, 3).map((e) => `${e.providerName}:${e.model}`).join(' → '), '…');
    events.length = 0;
    const claudeOut = await orchestrator.run('deep', 'Hard: check the workspace', ctx());
    assert.strictEqual(claudeOut, 'Claude finished after reading the files.');
    assert(events.some((e) => e.type === 'tool_result' && e.tool === 'list_files'), 'Claude used a tool');
    assert(events.some((e) => e.type === 'thinking'), "Claude's thinking is shown");
    const spent = router.spentToday('claude');
    // 2 calls × (1000 in × $4 + 500 out × $20) / 1M = $0.028
    assert(Math.abs(spent - 0.028) < 1e-9, `spend should be $0.028, got ${spent}`);
    console.log(`✓ Claude ran a tool loop with its thinking blocks sent back; spend tracked: $${spent.toFixed(3)}`);
    settings.providers.at(-1).dailyBudget = 0.02;
    events.length = 0;
    await orchestrator.run('deep', 'Hard: another task', ctx());
    const pick = events.find((e) => e.type === 'agent_model');
    assert(pick.provider !== 'Claude', 'over budget → Claude skipped');
    const st = router.status().find((r) => r.id === 'claude');
    assert(st.state === 'cooling' && /budget/i.test(st.cooldowns[0].reason));
    console.log(`✓ daily cap reached → Claude paused (${st.cooldowns[0].reason}); task went to ${pick.provider}:${pick.model}`);
    settings.providers.pop();

    // --- learning ---
    const saved = await brain.rememberFromTask('Find fries prices', 'Fries are FJD 3.10/kg landed.');
    assert(saved.length === 2);
    const lessons = await brain.learnFromFeedback({ task: 'Find fries prices', answer: 'FJD 3.10', mode: 'team', rating: -1, comment: 'you forgot duty' });
    assert(lessons.length === 1);
    const ctx2 = await brain.buildContext('fries landed cost with duty');
    assert(ctx2.text.includes('LESSONS') && ctx2.text.includes('FJD'), 'next task should see lessons and preferences');
    console.log('✓ memory keeper saved:', saved.join(' | '));
    console.log('✓ coach lesson:', lessons[0]);
    console.log('✓ next task context includes', ctx2.summary.memories.length, 'memories,', ctx2.summary.lessons.length, 'lessons,', ctx2.summary.passages.length, 'passages');

    // --- persistence ---
    const reloaded = new Brain(brainDir, () => settings);
    assert.strictEqual(reloaded.memories.length, brain.memories.length);
    assert.strictEqual(reloaded.docs.length, 1);
    console.log('✓ brain reloads from disk:', reloaded.status().memories, 'memories,', reloaded.status().lessons, 'lessons');

    // --- works without an embedding model (keyword fallback) ---
    settings.embedModel = 'missing-model';
    const kwHits = await new Brain(brainDir, () => ({ ...settings, ollamaUrl: 'http://127.0.0.1:1' })).searchKnowledge('lamb Lautoka');
    assert(kwHits.length && /Lautoka/.test(kwHits[0].text));
    console.log('✓ keyword fallback works when the search model is unavailable');

    // --- sandbox ---
    const tools = require('../src/tools');
    assert.throws(() => tools.safePath(ws, '../etc/passwd'));
    console.log('✓ sandbox blocks paths outside the workspace');

    console.log('\nALL TESTS PASSED');
  } catch (e) {
    console.error('FAILED', e); process.exitCode = 1;
  } finally { server.close(); }
});
