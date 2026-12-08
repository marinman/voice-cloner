const { contextBridge, ipcRenderer, webUtils } = require('electron');
contextBridge.exposeInMainWorld('vc', {
  onState: cb => ipcRenderer.on('state', (_e, s) => cb(s)),
  onLog: cb => ipcRenderer.on('log', (_e, l) => cb(l)),
  action: a => ipcRenderer.send('action', a),
  getLog: () => ipcRenderer.invoke('getLog'),
  // Lets the app read dropped files straight from disk instead of uploading them.
  pathForFile: file => { try { return webUtils.getPathForFile(file) || null; } catch (_) { return null; } },
});
