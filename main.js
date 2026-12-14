// Electron main process: owns the window, settings, and runs the agents.

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const ollama = require('./src/ollama');
const orchestrator = require('./src/orchestrator');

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
  enabledTools: { list_files: true, read_file: true, write_file: true, web_search: true, fetch_url: true, run_code: true },
};

let win;
let settings;
let current = null; // { controller }
const pendingApprovals = new Map();
let history = []; // [{ task, answer }] for follow-up questions

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    return { ...DEFAULTS, ...saved, enabledTools: { ...DEFAULTS.enabledTools, ...(saved.enabledTools || {}) } };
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
  createWindow();
});
app.on('window-all-closed', () => app.quit());

// ---------------- IPC ----------------
ipcMain.handle('settings:get', () => settings);
ipcMain.handle('settings:set', (_e, s) => {
  settings = { ...settings, ...s, enabledTools: { ...settings.enabledTools, ...(s.enabledTools || {}) } };
  saveSettings(settings);
  return settings;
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

ipcMain.handle('task:run', async (_e, { mode, task }) => {
  if (current) return { ok: false, error: 'A task is already running.' };
  const controller = new AbortController();
  current = { controller };
  const emit = (ev) => { if (win && !win.isDestroyed()) win.webContents.send('agent:event', ev); };

  const ctx = {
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
    emit({ type: 'final', text: answer });
    return { ok: true };
  } catch (e) {
    const msg = controller.signal.aborted ? 'Stopped.' : e.message;
    emit({ type: 'error', text: msg });
    return { ok: false, error: msg };
  } finally {
    current = null;
  }
});
