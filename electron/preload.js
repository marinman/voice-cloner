const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('vc', {
  onState: cb => ipcRenderer.on('state', (_e, s) => cb(s)),
  onLog: cb => ipcRenderer.on('log', (_e, l) => cb(l)),
  action: a => ipcRenderer.send('action', a),
  getLog: () => ipcRenderer.invoke('getLog'),
});
