// Tools the agents can call. File tools are locked to one workspace folder.
// run_code asks you for approval first (unless auto-approve is on).

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const MAX_OUTPUT = 8000;
const clip = (s, n = MAX_OUTPUT) => (s.length > n ? s.slice(0, n) + `\n...[cut, ${s.length - n} more chars]` : s);

// ---------- tool schemas (sent to the model) ----------
const fn = (name, description, properties, required) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

const SCHEMAS = {
  list_files: fn('list_files', 'List files and folders inside the workspace (or a subfolder of it).',
    { path: { type: 'string', description: 'Folder path relative to the workspace. Use "." for the root.' } }, ['path']),
  read_file: fn('read_file', 'Read a text file from the workspace.',
    { path: { type: 'string', description: 'File path relative to the workspace.' } }, ['path']),
  write_file: fn('write_file', 'Create or overwrite a text file in the workspace. Creates folders as needed.',
    { path: { type: 'string', description: 'File path relative to the workspace.' },
      content: { type: 'string', description: 'Full file contents.' } }, ['path', 'content']),
  web_search: fn('web_search', 'Search the web. Returns titles, links and snippets.',
    { query: { type: 'string', description: 'Search query.' } }, ['query']),
  fetch_url: fn('fetch_url', 'Download a web page and return its readable text.',
    { url: { type: 'string', description: 'Full http(s) URL.' } }, ['url']),
  search_knowledge: fn('search_knowledge', "Search the user's own documents in the knowledge base (price lists, SOPs, reports, etc.).",
    { query: { type: 'string', description: 'What to look for, in plain words.' } }, ['query']),
  recall: fn('recall', 'Search long-term memory for facts, preferences and past tasks.',
    { query: { type: 'string', description: 'What to remember, in plain words.' } }, ['query']),
  remember: fn('remember', 'Save an important fact or user preference to long-term memory for future tasks. Use sparingly, only for things worth knowing next time.',
    { text: { type: 'string', description: 'One short, standalone sentence.' },
      type: { type: 'string', enum: ['fact', 'preference'] } }, ['text']),
  run_code: fn('run_code', 'Run a short program in the workspace folder and return its output. The user must approve it first.',
    { language: { type: 'string', enum: ['python', 'javascript', 'bash'], description: 'Language.' },
      code: { type: 'string', description: 'Source code to run.' } }, ['language', 'code']),
};

const BRAIN = ['search_knowledge', 'recall'];
const TOOLSETS = {
  none: [],
  brain: [...BRAIN],
  research: ['web_search', 'fetch_url', 'list_files', 'read_file', ...BRAIN],
  readonly: ['list_files', 'read_file', ...BRAIN],
  files: ['list_files', 'read_file', 'write_file', ...BRAIN, 'remember'],
  all: ['list_files', 'read_file', 'write_file', 'web_search', 'fetch_url', 'run_code', ...BRAIN, 'remember'],
};

function schemasFor(setName, enabled, hasBrain = true) {
  return (TOOLSETS[setName] || [])
    .filter((n) => enabled[n] !== false)
    .filter((n) => hasBrain || !['search_knowledge', 'recall', 'remember'].includes(n))
    .map((n) => SCHEMAS[n]);
}

// ---------- sandbox ----------
function safePath(workspace, rel) {
  if (!workspace) throw new Error('No workspace folder is set. Choose one in Settings.');
  const root = fs.realpathSync(workspace);
  const target = path.resolve(root, rel || '.');
  const relToRoot = path.relative(root, target);
  if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    throw new Error(`Path "${rel}" is outside the workspace.`);
  }
  // If it exists, also check that symlinks don't escape.
  if (fs.existsSync(target)) {
    const real = fs.realpathSync(target);
    const r2 = path.relative(root, real);
    if (r2.startsWith('..') || path.isAbsolute(r2)) throw new Error(`Path "${rel}" links outside the workspace.`);
  }
  return target;
}

// ---------- web helpers ----------
function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(br|p|div|li|h[1-6]|tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

async function webSearch(query, settings, signal) {
  // Option 1: your own SearXNG instance (most reliable).
  if (settings.searxngUrl) {
    const url = `${settings.searxngUrl.replace(/\/$/, '')}/search?format=json&q=${encodeURIComponent(query)}`;
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`SearXNG returned ${res.status}`);
    const data = await res.json();
    return (data.results || []).slice(0, 8)
      .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.content || ''}`).join('\n') || 'No results.';
  }
  // Option 2: DuckDuckGo's plain-HTML page (no key needed).
  const res = await fetch('https://html.duckduckgo.com/html/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Mozilla/5.0 AgentCouncil' },
    body: `q=${encodeURIComponent(query)}`,
    signal,
  });
  const html = await res.text();
  const results = [];
  // Each result sits in its own block; split on the title link and read title, link and snippet from each piece.
  const blocks = html.split(/(?=<a[^>]*class="result__a")/).slice(1);
  for (const block of blocks) {
    if (results.length >= 8) break;
    const a = block.match(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    let link = a[1].replace(/&amp;/g, '&');
    const u = link.match(/uddg=([^&]+)/);
    if (u) link = decodeURIComponent(u[1]);
    if (/duckduckgo\.com\/y\.js/.test(link)) continue; // skip ads
    const s = block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/);
    results.push(`${results.length + 1}. ${htmlToText(a[2])}\n   ${link}\n   ${s ? htmlToText(s[1]) : ''}`);
  }
  return results.length ? results.join('\n') : 'No results (search page may have blocked the request; try setting a SearXNG URL).';
}

// ---------- executor ----------
function runProcess(language, code, cwd, signal, timeoutMs) {
  return new Promise((resolve) => {
    const ext = { python: '.py', javascript: '.js', bash: '.sh' }[language];
    const tmp = path.join(os.tmpdir(), `agent_${Date.now()}_${Math.random().toString(36).slice(2)}${ext}`);
    fs.writeFileSync(tmp, code);
    const cmd = {
      python: process.platform === 'win32' ? 'python' : 'python3',
      javascript: 'node',
      bash: 'bash',
    }[language];
    const child = spawn(cmd, [tmp], { cwd, env: process.env });
    let out = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); out += `\n[stopped after ${timeoutMs / 1000}s]`; }, timeoutMs);
    const onAbort = () => child.kill('SIGKILL');
    signal && signal.addEventListener('abort', onAbort);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (e) => (out += `\n[could not start ${cmd}: ${e.message}]`));
    child.on('close', (codeNum) => {
      clearTimeout(timer);
      signal && signal.removeEventListener('abort', onAbort);
      fs.rm(tmp, () => {});
      resolve(`exit code ${codeNum}\n${clip(out || '(no output)')}`);
    });
  });
}

/**
 * Execute one tool call. ctx = { settings, signal, requestApproval(agentName, language, code) => Promise<boolean> }
 */
async function execute(name, args, ctx, agentName) {
  const { settings, signal } = ctx;
  const ws = settings.workspace;
  switch (name) {
    case 'list_files': {
      const dir = safePath(ws, args.path || '.');
      const entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith('.agent'))
        .map((e) => (e.isDirectory() ? `${e.name}/` : `${e.name} (${fs.statSync(path.join(dir, e.name)).size} bytes)`));
      return entries.length ? entries.join('\n') : '(empty folder)';
    }
    case 'read_file': {
      const p = safePath(ws, args.path);
      return clip(fs.readFileSync(p, 'utf8'), 20000);
    }
    case 'write_file': {
      const p = safePath(ws, args.path);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, args.content ?? '');
      return `Wrote ${Buffer.byteLength(args.content ?? '')} bytes to ${args.path}`;
    }
    case 'web_search':
      return await webSearch(String(args.query || ''), settings, signal);
    case 'fetch_url': {
      const url = String(args.url || '');
      if (!/^https?:\/\//i.test(url)) throw new Error('Only http(s) URLs are allowed.');
      const res = await fetch(url, { signal, headers: { 'User-Agent': 'Mozilla/5.0 AgentCouncil' } });
      const type = res.headers.get('content-type') || '';
      const body = await res.text();
      return clip(type.includes('html') ? htmlToText(body) : body, 12000);
    }
    case 'search_knowledge': {
      if (!ctx.brain) throw new Error('No brain available.');
      const hits = await ctx.brain.searchKnowledge(String(args.query || ''), 5);
      return hits.length ? hits.map((h) => `[${h.doc}, part ${h.part}, match ${h.score}]\n${h.text}`).join('\n\n---\n\n')
        : 'Nothing in the knowledge base matched. Try other words, or the documents may not cover this.';
    }
    case 'recall': {
      if (!ctx.brain) throw new Error('No brain available.');
      const hits = await ctx.brain.recall(String(args.query || ''), 8);
      return hits.length ? hits.map((m) => `- [${m.type}] ${m.text}`).join('\n') : 'No matching memories.';
    }
    case 'remember': {
      if (!ctx.brain) throw new Error('No brain available.');
      if (settings.memoryEnabled === false) return 'Memory is turned off by the user.';
      const r = await ctx.brain.addMemory(String(args.text || ''), args.type === 'preference' ? 'preference' : 'fact', agentName);
      ctx.emit && ctx.emit({ type: 'memory_saved', text: String(args.text || ''), by: agentName });
      return r.updated ? 'Updated an existing memory.' : 'Saved to long-term memory.';
    }
    case 'run_code': {
      if (!ws) throw new Error('No workspace folder is set.');
      const ok = settings.autoApproveCode ? true : await ctx.requestApproval(agentName, args.language, args.code);
      if (!ok) return 'The user declined to run this code.';
      return await runProcess(args.language, String(args.code || ''), fs.realpathSync(ws), signal, (settings.codeTimeoutSec || 30) * 1000);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

module.exports = { schemasFor, execute, safePath, htmlToText };
