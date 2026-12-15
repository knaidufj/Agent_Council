// Electron main process: owns the window, settings, and runs the agents.

const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const ollama = require('./src/ollama');
const orchestrator = require('./src/orchestrator');
const { Brain } = require('./src/brain');
const { Router } = require('./src/providers/router');
const { PRESETS } = require('./src/providers/presets');
const openaiApi = require('./src/providers/openai');
const anthropicApi = require('./src/providers/anthropic');
const apiFor = (p) => (PRESETS[p.preset]?.api === 'anthropic' ? anthropicApi : openaiApi);

const DEFAULTS = {
  ollamaUrl: 'http://127.0.0.1:11434',
  leadModel: '',
  workerModel: '',
  workspace: '',
  searxngUrl: '',
  think: false,
  numCtx: 16384,
  temperature: 0.6,
  maxSteps: 5,
  maxToolSteps: 8,
  teamReview: true,
  debaters: 3,
  debateRounds: 2,
  debateWebSearch: true,
  reviewRounds: 3,
  autoApproveCode: false,
  codeTimeoutSec: 30,
  embedModel: 'nomic-embed-text',
  memoryEnabled: true,
  memoryAutoSave: true,
  lessonsEnabled: true,
  logTasks: true,
  memoryTopK: 8,
  // Cloud GPU services, tried in this order before this PC. Add a free key to switch one on.
  // Claude is last in the list, so easy tasks use the free services first; its top strength
  // means hard tasks go to Claude first. Its daily budget stops spending when reached.
  providers: ['nvidia', 'gemini', 'groq', 'openrouter', 'cerebras', 'anthropic'].map(newProvider),
  keys: {}, // encrypted API keys
  enabledTools: { list_files: true, read_file: true, write_file: true, web_search: true, fetch_url: true, run_code: true },
};

function newProvider(id) {
  return {
    id, preset: id, name: PRESETS[id].name, baseUrl: PRESETS[id].baseUrl, enabled: true,
    fastModel: '', powerModel: '', fastPower: null, powerPower: null, ...(PRESETS[id].defaults || {}),
  };
}

let win;
let settings;
let current = null; // { controller }
const pendingApprovals = new Map();
let history = []; // [{ task, answer }] for follow-up questions
let brain;
let router;
const keyCache = {}; // decrypted API keys, kept in memory only
const runs = new Map(); // runId -> { task, answer, mode } for feedback

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    const providers = saved.providers || DEFAULTS.providers;
    // Add services that were introduced after these settings were saved (e.g. Claude).
    for (const id of ['anthropic']) if (!providers.some((p) => p.preset === id)) providers.push(newProvider(id));
    return { ...DEFAULTS, ...saved, enabledTools: { ...DEFAULTS.enabledTools, ...(saved.enabledTools || {}) }, providers, keys: saved.keys || {} };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveSettings(s) {
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(s, null, 2));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0f1117',
    title: 'Agent Council',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Open links from answers in the normal browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); });
}

app.whenReady().then(() => {
  settings = loadSettings();
  const spendFile = path.join(app.getPath('userData'), 'spend.json');
  router = new Router(() => settings, getKey, {
    load: () => { try { return JSON.parse(fs.readFileSync(spendFile, 'utf8')); } catch { return {}; } },
    save: (d) => fs.writeFileSync(spendFile, JSON.stringify(d)),
  });
  brain = new Brain(path.join(app.getPath('userData'), 'brain'), () => settings,
    (p) => { if (win && !win.isDestroyed()) win.webContents.send('brain:progress', p); });
  brain.router = router;
  createWindow();
});

// ---------------- API keys (encrypted with the operating system's keychain when available) ----------------
function getKey(id) {
  if (id in keyCache) return keyCache[id];
  const stored = settings.keys?.[id];
  let k = '';
  if (stored) {
    try {
      k = stored.startsWith('plain:') ? stored.slice(6) : safeStorage.decryptString(Buffer.from(stored, 'base64'));
    } catch { k = ''; }
  }
  keyCache[id] = k;
  return k;
}
function setKey(id, key) {
  key = String(key || '').trim();
  settings.keys = settings.keys || {};
  if (!key) delete settings.keys[id];
  else settings.keys[id] = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(key).toString('base64') : `plain:${key}`;
  keyCache[id] = key;
  saveSettings(settings);
}
// The window never sees keys, only whether one is saved.
const publicSettings = () => {
  const { keys, ...rest } = settings;
  return { ...rest, providers: (settings.providers || []).map((p) => ({ ...p, hasKey: !!getKey(p.id) })), presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, { name: v.name, baseUrl: v.baseUrl, keyUrl: v.keyUrl, note: v.note, paid: !!v.paid }])) };
};
app.on('window-all-closed', () => app.quit());

// ---------------- IPC ----------------
ipcMain.handle('settings:get', () => publicSettings());
ipcMain.handle('settings:set', (_e, s) => {
  const { keys, presets, ...safe } = s; // keys only change through providers:setKey
  if (safe.providers) safe.providers = safe.providers.map(({ hasKey, ...p }) => p);
  settings = { ...settings, ...safe, enabledTools: { ...settings.enabledTools, ...(safe.enabledTools || {}) } };
  saveSettings(settings);
  return publicSettings();
});

// ---------------- Cloud providers ----------------
ipcMain.handle('providers:setKey', (_e, { id, key }) => { setKey(id, key); router.resetCooldowns(); return publicSettings(); });
ipcMain.handle('providers:status', () => router.status());
ipcMain.handle('providers:resetCooldowns', () => { router.resetCooldowns(); return router.status(); });
ipcMain.handle('providers:openKeyPage', (_e, url) => { if (/^https:\/\//.test(url)) shell.openExternal(url); });
ipcMain.handle('providers:models', async (_e, id) => {
  const p = (settings.providers || []).find((x) => x.id === id);
  if (!p) return { ok: false, error: 'Unknown provider' };
  try {
    let models = await apiFor(p).listModels(p.baseUrl, getKey(id));
    const filter = PRESETS[p.preset]?.modelFilter;
    if (filter) models = models.filter(filter);
    return { ok: true, models };
  } catch (e) { return { ok: false, error: e.status === 401 ? 'Key rejected (401). Check it was copied in full.' : e.message }; }
});
ipcMain.handle('providers:test', async (_e, id) => {
  const p = (settings.providers || []).find((x) => x.id === id);
  if (!p) return { ok: false, error: 'Unknown provider' };
  const model = p.fastModel || p.powerModel;
  if (!model) return { ok: false, error: 'Pick a model first.' };
  const t0 = Date.now();
  try {
    const r = await apiFor(p).chat({ baseUrl: p.baseUrl, apiKey: getKey(id), model, messages: [{ role: 'user', content: 'Reply with the single word: ready' }], temperature: 0, maxTokens: 2000, firstByteTimeoutMs: 30000 });
    return { ok: true, reply: (r.content || '').trim().slice(0, 60), ms: Date.now() - t0 };
  } catch (e) { return { ok: false, error: e.message.slice(0, 300) }; }
});

ipcMain.handle('models:list', async () => {
  try { return { ok: true, models: await ollama.listModels(settings.ollamaUrl) }; }
  catch (e) { return { ok: false, error: `Can't reach Ollama at ${settings.ollamaUrl}. Is it running? (${e.message})` }; }
});

ipcMain.handle('workspace:choose', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Choose the agents\' workspace folder' });
  if (r.canceled || !r.filePaths[0]) return settings.workspace;
  settings.workspace = r.filePaths[0];
  saveSettings(settings);
  return settings.workspace;
});
ipcMain.handle('workspace:open', () => settings.workspace && shell.openPath(settings.workspace));

ipcMain.handle('approval:answer', (_e, { approvalId, ok }) => {
  const resolve = pendingApprovals.get(approvalId);
  if (resolve) { pendingApprovals.delete(approvalId); resolve(!!ok); }
});

ipcMain.handle('session:clear', () => { history = []; return true; });

ipcMain.handle('transcript:save', async (_e, markdown) => {
  const r = await dialog.showSaveDialog(win, {
    defaultPath: path.join(settings.workspace || app.getPath('documents'), `agent-session-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.md`),
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, markdown);
  return r.filePath;
});

ipcMain.handle('task:stop', () => { if (current) current.controller.abort(); return true; });

ipcMain.handle('task:run', async (_e, { mode, task, localOnly }) => {
  if (current) return { ok: false, error: 'A task is already running.' };
  const controller = new AbortController();
  current = { controller };
  const emit = (ev) => { if (win && !win.isDestroyed()) win.webContents.send('agent:event', ev); };

  const runId = `run_${Date.now()}`;
  const ctx = {
    brain,
    router,
    localOnly: !!localOnly,
    settings: { ...settings },
    signal: controller.signal,
    emit,
    requestApproval: (agentName, language, code) => new Promise((resolve) => {
      const approvalId = `ap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      pendingApprovals.set(approvalId, resolve);
      controller.signal.addEventListener('abort', () => { if (pendingApprovals.delete(approvalId)) resolve(false); });
      emit({ type: 'approval_request', approvalId, agent: agentName, language, code });
    }),
  };

  try {
    const answer = await orchestrator.run(mode, task, ctx, history);
    history.push({ task, answer });
    runs.set(runId, { task, answer, mode: ctx.chosenMode || mode, localOnly: !!localOnly });
    emit({ type: 'final', text: answer, runId, mode: ctx.chosenMode || mode });
    // Memory Keeper runs after you already have the answer.
    try {
      emit({ type: 'notice', text: 'Brain is saving what it learned…', transient: true });
      const saved = await brain.rememberFromTask(task, answer, { localOnly: !!localOnly });
      emit({ type: 'memories_saved', items: saved });
    } catch (e) {
      emit({ type: 'notice', text: `Couldn't update memory: ${e.message}` });
    }
    return { ok: true };
  } catch (e) {
    const msg = controller.signal.aborted ? 'Stopped.' : e.message;
    emit({ type: 'error', text: msg });
    return { ok: false, error: msg };
  } finally {
    current = null;
  }
});

// ---------------- Brain ----------------
ipcMain.handle('brain:status', () => brain.status());
ipcMain.handle('brain:memories', () => brain.listMemories());
ipcMain.handle('brain:addMemory', (_e, { text, type }) => brain.addMemory(text, type || 'fact', 'you'));
ipcMain.handle('brain:editMemory', (_e, { id, text, type }) => brain.editMemory(id, { text, type }));
ipcMain.handle('brain:deleteMemory', (_e, id) => brain.deleteMemory(id));
ipcMain.handle('brain:lessons', () => brain.listLessons());
ipcMain.handle('brain:addLesson', (_e, text) => brain.addLesson(text, 'you'));
ipcMain.handle('brain:editLesson', (_e, { id, text }) => brain.editLesson(id, text));
ipcMain.handle('brain:deleteLesson', (_e, id) => brain.deleteLesson(id));
ipcMain.handle('brain:docs', () => brain.listDocs());
ipcMain.handle('brain:removeDoc', (_e, id) => brain.removeDocument(id));
ipcMain.handle('brain:reindex', async () => { await brain.reindex(); return brain.status(); });
ipcMain.handle('brain:search', (_e, q) => brain.searchKnowledge(q, 8));
ipcMain.handle('brain:openFolder', () => shell.openPath(brain.dir));

ipcMain.handle('brain:addDocs', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Add documents to the knowledge base',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Documents', extensions: brain.status().supported.map((e) => e.slice(1)) }, { name: 'All files', extensions: ['*'] }],
  });
  if (r.canceled) return { added: [], errors: [] };
  const added = []; const errors = [];
  for (const f of r.filePaths) {
    try { added.push(await brain.addDocument(f)); } catch (e) { errors.push(`${path.basename(f)}: ${e.message}`); }
  }
  return { added, errors };
});

ipcMain.handle('brain:feedback', async (_e, { runId, rating, comment }) => {
  const run = runs.get(runId);
  if (!run) return { ok: false, error: 'That answer is from an earlier app session, so it can\'t be rated now.' };
  try {
    const lessons = await brain.learnFromFeedback({ ...run, rating, comment });
    return { ok: true, lessons };
  } catch (e) { return { ok: false, error: e.message }; }
});
