const {contextBridge, ipcRenderer} = require('electron');
const MAX_CHUNK = 1024 * 1024;
const MAX_EDIT_LENGTH = 64 * 1024;
const HANDLE_ACTIONS = new Set(['read', 'write', 'finalize', 'cancel', 'closeSource', 'saveOutput']);
const NO_ARG_ACTIONS = new Set(['pickSource', 'createOutput', 'listVideos', 'pickVideo', 'clearVideos']);
const LIBRARY_ID_ACTIONS = new Set(['openVideo', 'relinkVideo', 'saveVideoEdits', 'forgetVideo']);

async function invoke(action, args) {
  if (NO_ARG_ACTIONS.has(action)) return ipcRenderer.invoke('clearwater:files', action);
  if (LIBRARY_ID_ACTIONS.has(action)) {
    if (typeof args?.id !== 'string' || args.id.length !== 36) throw Error('Invalid desktop video entry.');
    const request = {id:args.id};
    if (action === 'saveVideoEdits') {
      if (args.recipe !== undefined) {
        request.recipeJson = args.recipe === null ? null : JSON.stringify(args.recipe);
        if (request.recipeJson?.length > MAX_EDIT_LENGTH) throw Error('Video recipe is too large.');
      }
      if (args.thumbnail !== undefined) {
        if (args.thumbnail !== null && (typeof args.thumbnail !== 'string' || args.thumbnail.length > MAX_EDIT_LENGTH)) throw Error('Invalid video thumbnail.');
        request.thumbnail = args.thumbnail;
      }
    }
    return ipcRenderer.invoke('clearwater:files', action, request);
  }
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
