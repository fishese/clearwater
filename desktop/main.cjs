const {app, BrowserWindow, protocol, net, session, ipcMain, dialog} = require('electron');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {existsSync} = require('node:fs');
const {APP_ORIGIN, assetPath, isAppUrl} = require('./shell.cjs');

// A separate, local prototype profile never opens the web/mobile library.
const smokeProfile = process.env.CLEARWATER_SMOKE_PROFILE;
if (smokeProfile && !/^[a-f0-9-]{36}$/.test(smokeProfile)) throw Error('Invalid smoke profile identity.');
app.setPath('userData', path.join(__dirname, 'profile', smokeProfile || 'manual'));
// Electron's instance lock uses the userData path, so independent smoke profiles remain isolated.
if (!app.requestSingleInstanceLock()) app.exit(0);
app.enableSandbox();
protocol.registerSchemesAsPrivileged([{scheme:'clearwater', privileges:{standard:true, secure:true, supportFetchAPI:true, stream:true, allowServiceWorkers:true}}]);
let win;
let fileIO;
let fileIOClosed = false;
app.whenReady().then(async () => {
  const isolated = session.fromPartition('persist:clearwater-desktop-feasibility');
  isolated.protocol.handle('clearwater', async request => {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', {status:405});
    const file = assetPath(request.url, path.join(__dirname, '../editor/dist'), path.join(__dirname, 'generated'));
    if (!file) return new Response('Forbidden', {status:403});
    try { return await net.fetch(pathToFileURL(file).href, {method:request.method}); }
    catch { return new Response('Not found', {status:404}); }
  });
  // Only bundled resources and local object URLs are available to the prototype.
  isolated.webRequest.onBeforeRequest((details, callback) => callback({cancel: !isAppUrl(details.url) && !/^(blob:|data:)/.test(details.url)}));
  isolated.setPermissionCheckHandler(() => false);
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  const preload = path.join(__dirname, 'preload.cjs');
  win = new BrowserWindow({width:1440, height:960, show:false, title:'ClearWater desktop feasibility', webPreferences:{session:isolated, sandbox:true, contextIsolation:true, nodeIntegration:false, nodeIntegrationInWorker:false, webviewTag:false, ...(existsSync(preload) ? {preload} : {})}});
  win.webContents.setWindowOpenHandler(() => ({action:'deny'}));
  win.webContents.on('will-navigate', (event, url) => {if (!isAppUrl(url)) event.preventDefault();});
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  const ioBridge = path.join(__dirname, 'ipc.cjs');
  if (existsSync(ioBridge)) {
    fileIO = await require(ioBridge).installFileIO({ipcMain, dialog, window:win, profileRoot:app.getPath('userData')});
    app.clearwaterFileIO = fileIO.harness;
  }
  win.once('ready-to-show', () => win.show());
  await win.loadURL(`${APP_ORIGIN}/`);
}).catch(error => {console.error(error); app.exit(1);});
app.on('second-instance', () => {
  if (win?.isMinimized()) win.restore();
  win?.focus();
});
app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if (!fileIO || fileIOClosed) return;
  event.preventDefault();
  void fileIO.close().finally(() => {
    fileIOClosed = true;
    app.quit();
  });
});
