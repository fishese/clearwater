const {contextBridge, ipcRenderer} = require('electron');
const MAX_CHUNK = 1024 * 1024;
const HANDLE_ACTIONS = new Set(['read', 'write', 'finalize', 'cancel', 'closeSource', 'saveOutput']);

async function invoke(action, args) {
  if (action === 'pickSource' || action === 'createOutput') return ipcRenderer.invoke('clearwater:files', action);
  if (!HANDLE_ACTIONS.has(action) || typeof args?.token !== 'string' || args.token.length > 36) throw Error('Invalid file request.');
  const request = {token:args.token};
  if (action === 'read') {
    request.offset = args.offset;
    request.length = args.length;
  }
  if (action === 'write') {
    if (!(args.data instanceof Uint8Array) || args.data.byteLength > MAX_CHUNK) throw Error('Invalid write.');
    request.offset = args.offset;
    request.data = args.data;
  }
  if (action === 'saveOutput' && typeof args.suggestedName === 'string') request.suggestedName = args.suggestedName.slice(0, 200);
  return ipcRenderer.invoke('clearwater:files', action, request);
}

contextBridge.exposeInMainWorld('desktopFiles', Object.freeze({invoke}));
