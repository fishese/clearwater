const {app, BrowserWindow, Menu, protocol, net, session, shell, ipcMain, dialog} = require('electron');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {existsSync} = require('node:fs');
const {APP_ORIGIN, assetPath, isAppUrl, isSafeExternalUrl} = require('./shell.cjs');

// Smoke tests use isolated profile directories; packaged releases use the standard OS userData directory.
const smokeProfile = process.env.CLEARWATER_SMOKE_PROFILE;
if (smokeProfile) {
  if (!/^[a-f0-9-]{36}$/.test(smokeProfile)) throw Error('Invalid smoke profile identity.');
  const baseDir = app.isPackaged ? path.join(os.tmpdir(), 'clearwater-smoke') : path.join(__dirname, 'profile');
  app.setPath('userData', path.join(baseDir, smokeProfile));
} else if (!app.isPackaged) {
  app.setPath('userData', path.join(__dirname, 'profile', 'manual'));
}
// Electron's instance lock uses the userData path, so independent smoke profiles remain isolated.
if (!app.requestSingleInstanceLock()) app.exit(0);
app.enableSandbox();
protocol.registerSchemesAsPrivileged([{scheme:'clearwater', privileges:{standard:true, secure:true, supportFetchAPI:true, stream:true, allowServiceWorkers:true}}]);

const editorRoot = existsSync(path.join(__dirname, 'editor-dist', 'index.html'))
  ? path.join(__dirname, 'editor-dist')
  : path.join(__dirname, '../editor/dist');
const harnessRoot = !app.isPackaged ? path.join(__dirname, 'generated') : null;
const iconPath = path.join(__dirname, 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const windowIcon = existsSync(iconPath) ? iconPath : undefined;

let win;
let fileIO;
let fileIOClosed = false;
let isolatedSession;

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{role:'appMenu'}] : []),
    {label:'File', submenu:[isMac ? {role:'close'} : {role:'quit'}]},
    {label:'Edit', submenu:[{role:'undo'}, {role:'redo'}, {type:'separator'}, {role:'cut'}, {role:'copy'}, {role:'paste'}, {role:'selectAll'}]},
    {label:'View', submenu:[
      {role:'reload'},
      ...(!app.isPackaged ? [{role:'toggleDevTools'}] : []),
      {type:'separator'},
      {role:'resetZoom'},
      {role:'zoomIn'},
      {role:'zoomOut'},
      {type:'separator'},
      {role:'togglefullscreen'},
    ]},
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createMainWindow() {
  const preload = path.join(__dirname, 'preload.cjs');
  win = new BrowserWindow({
    width:1440,
    height:960,
    minWidth:800,
    minHeight:600,
    show:false,
    title:'ClearWater',
    ...(windowIcon ? {icon:windowIcon} : {}),
    webPreferences:{
      session:isolatedSession,
      sandbox:true,
      contextIsolation:true,
      nodeIntegration:false,
      nodeIntegrationInWorker:false,
      webviewTag:false,
      ...(existsSync(preload) ? {preload} : {}),
    },
  });
  win.webContents.setWindowOpenHandler(({url}) => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
    return {action:'deny'};
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
  });
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  const ioBridge = path.join(__dirname, 'ipc.cjs');
  if (existsSync(ioBridge)) {
    const profileRoot = app.getPath('userData');
    fileIO = await require(ioBridge).installFileIO({
      ipcMain,
      dialog,
      window:win,
      profileRoot,
      tempRoot:path.join(profileRoot, 'tmp'),
      enableHarness:!app.isPackaged,
      cleanupStale:true,
    });
    if (!app.isPackaged) app.clearwaterFileIO = fileIO.harness;
  }
  win.on('closed', () => { win = null; });
  win.once('ready-to-show', () => win.show());
  await win.loadURL(`${APP_ORIGIN}/`);
}

app.whenReady().then(async () => {
  buildMenu();
  isolatedSession = session.fromPartition('persist:clearwater');
  isolatedSession.protocol.handle('clearwater', async request => {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', {status:405});
    const file = assetPath(request.url, editorRoot, harnessRoot);
    if (!file) return new Response('Forbidden', {status:403});
    try { return await net.fetch(pathToFileURL(file).href, {method:request.method}); }
    catch { return new Response('Not found', {status:404}); }
  });
  // Only bundled resources and local object URLs are available to the app.
  isolatedSession.webRequest.onBeforeRequest((details, callback) => callback({cancel: !isAppUrl(details.url) && !/^(blob:|data:)/.test(details.url)}));
  isolatedSession.setPermissionCheckHandler(() => false);
  isolatedSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  await createMainWindow();
}).catch(error => { console.error(error); app.exit(1); });

app.on('activate', () => {
  if (!win && isolatedSession) void createMainWindow();
});
app.on('second-instance', () => {
  if (win?.isMinimized()) win.restore();
  win?.focus();
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', event => {
  if (!fileIO || fileIOClosed) return;
  event.preventDefault();
  void fileIO.close().finally(() => {
    fileIOClosed = true;
    app.quit();
  });
});
