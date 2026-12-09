const {createFileIO, MAX_CHUNK} = require('./io.cjs');
const {APP_ORIGIN} = require('./shell.cjs');

const CHANNEL = 'clearwater:files';
const FILE_ACTIONS = new Set(['read', 'createOutput', 'write', 'finalize', 'cancel', 'closeSource']);
const MAX_PENDING = 4;

function suggestedName(name) {
  const safe = (typeof name === 'string' ? name.slice(0, 200) : '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.mp4$/i, '')
    .replace(/^[ .]+|[ .]+$/g, '')
    .slice(0, 150);
  return (safe && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe) ? safe : 'ClearWater video') + '.mp4';
}

function fileError(error) {
  // Node filesystem errors can contain absolute paths. Send only safe messages to the renderer.
  switch (error.code) {
    case 'EEXIST': return Error('A file already exists at that destination. Choose a new name.');
    case 'ENOSPC': return Error('There is not enough disk space to complete the video operation.');
    case 'EPERM':
    case 'EACCES':
    case 'EROFS': return Error('The selected location does not permit this file operation.');
    case 'EMLINK':
    case 'EXDEV':
    case 'ENOTSUP':
    case 'EOPNOTSUPP': return Error('The selected destination does not support saving without overwriting.');
    case 'ENOENT': return Error('The selected file or folder is no longer available.');
    default: return error.code ? Error('The video file operation failed.') : error;
  }
}

async function installFileIO({ipcMain, dialog, window, tempRoot}) {
  const harness = await createFileIO({tempRoot});
  const editor = await createFileIO({tempRoot, retainFinalized:false}).catch(async error => {
    await harness.close();
    throw error;
  });
  const contents = window.webContents;
  let pending = 0;
  let tail = Promise.resolve();
  let closing;
  const cleanups = new Map();

  function requestScope(event) {
    if (closing || event.sender !== contents || !event.senderFrame || event.senderFrame !== contents.mainFrame) return null;
    if (event.senderFrame.url === APP_ORIGIN + '/') return editor;
    if (event.senderFrame.url === APP_ORIGIN + '/desktop-feasibility.html') return harness;
    return null;
  }

  async function dispatch(files, action, args) {
    if (action === 'pickSource') {
      const selection = await dialog.showOpenDialog(window, {
        properties:['openFile'],
        filters:[{name:'MP4 and MOV video', extensions:['mp4', 'mov']}],
      });
      if (selection.canceled || closing) return null;
      if (selection.filePaths.length !== 1 || !/\.(mp4|mov)$/i.test(selection.filePaths[0])) throw Error('Choose one MP4 or MOV video.');
      return files.openSource(selection.filePaths[0]);
    }
    if (action === 'saveOutput' && files === editor) {
      if (!files.isFinalized(args?.token)) throw Error('The video export is unfinished.');
      const selection = await dialog.showSaveDialog(window, {
        title:'Save edited video',
        defaultPath:suggestedName(args?.suggestedName),
        filters:[{name:'MP4 video', extensions:['mp4']}],
      });
      if (selection.canceled || closing) return {status:'cancelled'};
      if (!selection.filePath) throw Error('Choose an MP4 destination.');
      return files.saveOutput({token:args.token, destination:selection.filePath, isCancelled:() => !!closing});
    }
    if (!FILE_ACTIONS.has(action)) throw Error('Unknown file operation.');
    return files[action](args);
  }

  ipcMain.handle(CHANNEL, async (event, action, args) => {
    const files = requestScope(event);
    if (!files) throw Error('Unauthorized file request.');
    if (action === 'write' && (!(args?.data instanceof Uint8Array) || args.data.byteLength > MAX_CHUNK)) throw Error('Invalid write.');
    if (action === 'cancel' || action === 'closeSource') {
      const token = args?.token;
      if (typeof token !== 'string' || token.length > 36) throw Error('Invalid file request.');
      // A renderer can always release a live token even when all normal I/O slots are busy.
      // Coalesce repeated cleanup requests; only live tokens can acquire a cleanup slot.
      if (!files.canCleanup(action, token)) return files[action]({token});
      if (cleanups.has(token)) return cleanups.get(token);
      const operation = tail.then(() => files[action]({token})).catch(error => { throw fileError(error); });
      cleanups.set(token, operation);
      tail = operation.catch(() => {});
      try { return await operation; }
      finally { cleanups.delete(token); }
    }
    if (pending >= MAX_PENDING) throw Error('File I/O queue is full.');
    pending++;
    const operation = tail.then(() => {
      if (requestScope(event) !== files) throw Error('Unauthorized file request.');
      return dispatch(files, action, args);
    });
    tail = operation.catch(() => {});
    try { return await operation; }
    catch (error) { throw fileError(error); }
    finally { pending--; }
  });

  function close() {
    if (!closing) {
      ipcMain.removeHandler(CHANNEL);
      closing = tail.then(() => Promise.all([harness.close(), editor.close()]));
    }
    return closing;
  }
  window.on('closed', () => { void close(); });
  contents.on('render-process-gone', () => { void close(); });
  return {harness, close};
}

module.exports = {installFileIO};
