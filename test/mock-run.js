// Runs every mode and the brain against a fake Ollama server, so the logic can
// be checked without a GPU. Usage: npm test
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const orchestrator = require('../src/orchestrator');
const { Brain } = require('../src/brain');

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

let calls = 0;
let coordinatorPick = 'team';
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const b = JSON.parse(body || '{}');
    if (req.url === '/api/embed') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ embeddings: b.input.map(fakeEmbed) }));
    }
    calls++;
    const sys = b.messages?.[0]?.content || '';
    const last = b.messages[b.messages.length - 1];
    let msg;
    if (sys.includes('You are the Coordinator')) {
      msg = { content: JSON.stringify({ mode: coordinatorPick, reason: `mock picked ${coordinatorPick}` }) };
    } else if (sys.includes('Memory Keeper')) {
      msg = { content: JSON.stringify({ memories: [{ text: 'Kartik prefers prices in FJD.', type: 'preference' }, { text: 'Main fries supplier is in Christchurch.', type: 'fact' }] }) };
    } else if (sys.includes('You are the Coach')) {
      msg = { content: JSON.stringify({ lessons: ['Always include freight and duty in landed cost.'] }) };
    } else if (b.format) {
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
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    const text = msg.content;
    res.write(JSON.stringify({ message: { role: 'assistant', content: text.slice(0, 5) } }) + '\n');
    res.write(JSON.stringify({ message: { role: 'assistant', content: text.slice(5), tool_calls: msg.tool_calls }, done: true }) + '\n');
    res.end();
  });
});

server.listen(0, async () => {
  const port = server.address().port;
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-'));
  const settings = {
    ollamaUrl: `http://127.0.0.1:${port}`, leadModel: 'mock', embedModel: 'nomic-embed-text', workspace: ws,
    enabledTools: {}, maxToolSteps: 4, debaters: 2, debateRounds: 1, reviewRounds: 3,
  };
  const brain = new Brain(brainDir, () => settings);
  const events = [];
  const ctx = () => ({ brain, settings: { ...settings }, signal: new AbortController().signal, emit: (e) => events.push(e), requestApproval: async () => true });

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
    const results = events.filter((e) => e.type === 'tool_result').map((e) => `${e.tool}: ${e.result.slice(0, 60).replace(/\n/g, ' ')}`);
    console.log('✓ team mode final:', t); results.forEach((r) => console.log('    tool', r));
    assert(results.some((r) => r.includes('hi from agent')), 'code should run');
    assert(results.some((r) => r.startsWith('search_knowledge') && r.includes('freight-rates.md')), 'agent should search knowledge');
    assert(results.some((r) => r.startsWith('remember: Saved')), 'agent should save memory');
    assert(events.some((e) => e.type === 'brain_context'), 'brain context should be shown: ' + JSON.stringify(events.filter((e) => e.type === 'notice')));

    // --- auto mode routes ---
    for (const pick of ['direct', 'debate', 'review']) {
      coordinatorPick = pick; calls = 0; events.length = 0;
      const c = ctx();
      const out = await orchestrator.run('auto', 'test question', c);
      const route = events.find((e) => e.type === 'route');
      assert(route && route.mode === pick && c.chosenMode === pick, `auto should route to ${pick}`);
      console.log(`✓ auto → ${pick}:`, out, '| agents:', events.filter((e) => e.type === 'agent_start').map((e) => e.name).join(', '));
    }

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
