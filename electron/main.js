// Voice Cloner — Electron shell around the local Python app.
const { app, BrowserWindow, Menu, shell, dialog, ipcMain } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

let win = null;
let py = null;          // the Python app process
let setupProc = null;   // Setup.command while it runs
let appUrl = null;
let quitting = false;
let logBuf = [];

// ------------------------------------------------------------------ folder

const configFile = () => path.join(app.getPath('userData'), 'config.json');

function isProjectDir(dir) {
  return dir && fs.existsSync(path.join(dir, 'app', 'server.py'));
}

function findRoot() {
  // 1. Saved choice  2. Folder the .app sits in  3. ~/voice cloner
  try {
    const saved = JSON.parse(fs.readFileSync(configFile(), 'utf8')).root;
    if (isProjectDir(saved)) return saved;
  } catch (_) {}
  const candidates = [];
  if (process.env.VC_ROOT) candidates.push(process.env.VC_ROOT);
  // .../voice cloner/Voice Cloner.app/Contents/Resources/app.asar -> .../voice cloner
  const exe = app.getPath('exe');
  const bundle = exe.includes('.app/') ? exe.slice(0, exe.indexOf('.app/') + 4) : null;
  if (bundle) candidates.push(path.dirname(bundle));
  candidates.push(path.join(__dirname, '..'));
  candidates.push(path.join(os.homedir(), 'voice cloner'));
  return candidates.find(isProjectDir) || null;
}

function saveRoot(root) {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify({ root }, null, 2));
}

let ROOT = null;
const pythonPath = () => path.join(ROOT, '.venvs', 'app', 'bin', 'python');
const isInstalled = () =>
  ['app', 'chatterbox', 'f5'].every(e => fs.existsSync(path.join(ROOT, '.venvs', e, 'bin', 'python')));

// ------------------------------------------------------------------ UI helpers

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function showScreen(state, extra = {}) {
  appUrl = null;
  const load = () => send('state', { state, root: ROOT, ...extra });
  const file = path.join(__dirname, 'loading.html');
  if (win.webContents.getURL().startsWith('file:') && win.webContents.getURL().includes('loading.html')) {
    load();
  } else {
    win.loadFile(file).then(load);
  }
}

function log(line) {
  logBuf.push(line);
  if (logBuf.length > 400) logBuf = logBuf.slice(-400);
  send('log', line);
}

// ------------------------------------------------------------------ python app

function waitForServer(url, tries = 120) {
  return new Promise((resolve, reject) => {
    const attempt = n => {
      http.get(url, res => { res.resume(); resolve(); })
        .on('error', () => (n <= 0 ? reject(new Error('timeout')) : setTimeout(() => attempt(n - 1), 500)));
    };
    attempt(tries);
  });
}

function startPython() {
  if (py) return;
  showScreen('starting');
  const env = {
    ...process.env,
    VC_NO_BROWSER: '1',
    PYTHONUNBUFFERED: '1',
    PATH: `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
  };
  py = spawn(pythonPath(), [path.join(ROOT, 'app', 'server.py')], {
    cwd: ROOT, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onData = buf => {
    for (const line of buf.toString().split('\n')) {
      if (!line.trim()) continue;
      log(line);
      const m = line.match(/VC_URL (\S+)/);
      if (m && !appUrl) {
        appUrl = m[1];
        waitForServer(appUrl)
          .then(() => win && !win.isDestroyed() && win.loadURL(appUrl + '/?shell=electron'))
          .catch(() => showScreen('error', { message: 'The app did not start in time.', log: logBuf.slice(-40).join('\n') }));
      }
    }
  };
  py.stdout.on('data', onData);
  py.stderr.on('data', onData);
  py.on('exit', code => {
    py = null;
    if (!quitting) showScreen('error', { message: `The app stopped (exit code ${code}).`, log: logBuf.slice(-40).join('\n') });
  });
}

function stopPython() {
  if (!py) return;
  const pid = py.pid;
  try { process.kill(-pid, 'SIGTERM'); } catch (_) {}
  setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch (_) {} }, 3000);
  py = null;
}

// ------------------------------------------------------------------ setup

function runSetup() {
  if (setupProc) return;
  stopPython();
  showScreen('installing');
  setupProc = spawn('/bin/bash', [path.join(ROOT, 'Setup.command')], {
    cwd: ROOT,
    env: { ...process.env, PATH: `${path.join(os.homedir(), '.local', 'bin')}:/usr/bin:/bin:/usr/sbin:/sbin`, VC_FROM_APP: '1' },
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onData = b => b.toString().split(/\r?\n|\r/).filter(l => l.trim()).forEach(log);
  setupProc.stdout.on('data', onData);
  setupProc.stderr.on('data', onData);
  setupProc.on('exit', code => {
    setupProc = null;
    if (quitting) return;
    if (code === 0 && isInstalled()) startPython();
    else showScreen('error', { message: `Setup failed (exit code ${code}).`, log: logBuf.slice(-60).join('\n') });
  });
}

// ------------------------------------------------------------------ boot

async function chooseFolder() {
  const r = await dialog.showOpenDialog(win, {
    title: 'Find your "voice cloner" folder',
    properties: ['openDirectory'],
    defaultPath: os.homedir(),
  });
  if (r.canceled || !r.filePaths[0]) return;
  if (!isProjectDir(r.filePaths[0])) {
    dialog.showErrorBox('Not the right folder', 'That folder doesn\'t contain the Voice Cloner files (app/app.py).');
    return;
  }
  ROOT = r.filePaths[0];
  saveRoot(ROOT);
  boot();
}

function boot() {
  if (!ROOT) ROOT = findRoot();
  if (!ROOT) return showScreen('nofolder');
  saveRoot(ROOT);
  if (!isInstalled()) return showScreen('needsetup');
  startPython();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1240, height: 920, minWidth: 820, minHeight: 600,
    title: 'Voice Cloner',
    backgroundColor: '#0c0c10',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 16 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  // Links that want a new window open in the normal browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (appUrl && url.startsWith(appUrl) && url.includes('/files/')) {
      win.webContents.downloadURL(url);
    } else {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  // Downloads go straight to ~/Downloads.
  win.webContents.session.on('will-download', (_e, item) => {
    item.setSavePath(path.join(app.getPath('downloads'), item.getFilename()));
    item.once('done', (_e2, state) => {
      if (state === 'completed') shell.showItemInFolder(item.getSavePath());
    });
  });
  win.on('closed', () => { win = null; });
  boot();
}

function openSub(sub) {
  if (!ROOT) return;
  const p = path.join(ROOT, sub);
  fs.mkdirSync(p, { recursive: true });
  shell.openPath(p);
}

function buildMenu() {
  const template = [
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        { label: 'Open Outputs Folder', accelerator: 'CmdOrCtrl+Shift+O', click: () => openSub('outputs') },
        { label: 'Open Voices Folder', click: () => openSub('voices') },
        { label: 'Open Logs Folder', click: () => openSub('logs') },
        { type: 'separator' },
        { label: 'Restart Engine', click: () => { stopPython(); setTimeout(startPython, 800); } },
        { label: 'Run Setup Again…', click: () => runSetup() },
        { label: 'Change Folder…', click: () => chooseFolder() },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

ipcMain.on('action', (_e, action) => {
  if (action === 'setup') runSetup();
  if (action === 'retry') { stopPython(); setTimeout(boot, 500); }
  if (action === 'choose') chooseFolder();
  if (action === 'logs') openSub('logs');
});
ipcMain.handle('getLog', () => logBuf.join('\n'));

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => { buildMenu(); createWindow(); });
  app.on('activate', () => { if (!win) createWindow(); });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    quitting = true;
    stopPython();
    if (setupProc) { try { process.kill(-setupProc.pid, 'SIGTERM'); } catch (_) {} }
  });
}
