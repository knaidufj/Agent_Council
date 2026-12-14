const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (s) => ipcRenderer.invoke('settings:set', s),
  listModels: () => ipcRenderer.invoke('models:list'),
  chooseWorkspace: () => ipcRenderer.invoke('workspace:choose'),
  openWorkspace: () => ipcRenderer.invoke('workspace:open'),
  run: (mode, task) => ipcRenderer.invoke('task:run', { mode, task }),
  stop: () => ipcRenderer.invoke('task:stop'),
  answerApproval: (approvalId, ok) => ipcRenderer.invoke('approval:answer', { approvalId, ok }),
  clearSession: () => ipcRenderer.invoke('session:clear'),
  saveTranscript: (md) => ipcRenderer.invoke('transcript:save', md),
  onEvent: (cb) => ipcRenderer.on('agent:event', (_e, ev) => cb(ev)),
});
