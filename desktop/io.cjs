// Main-process only. Opaque handles never give the renderer filesystem authority.
const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash, randomUUID} = require('node:crypto');
const MAX_CHUNK = 1024 * 1024;
const MAX_OUTPUT = 16 * 1024 * 1024 * 1024;
const MAX_SOURCES = 32;
const MAX_ACTIVE_OUTPUTS = 2;
// Keep in sync with the desktop import guard in editor/src/core/platform-limits.ts.
const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
function integer(value) { return Number.isSafeInteger(value) && value >= 0; }
function allowed(file) {
  const resolved = path.resolve(file).replaceAll('/', '\\').toLowerCase();
  const local = resolved.startsWith('\\\\?\\') ? resolved.slice(4) : resolved;
  if (resolved.startsWith('\\\\.\\') || /^z:/.test(local) || ['d:\\private', 'd:\\privatedata', 'd:\\keystores'].some(root => local === root || local.startsWith(root + '\\'))) throw Error('Restricted file location.');
}
function sameFile(a, b) { return a.dev === b.dev && a.ino === b.ino; }
function identity(stat) {
  return {dev:String(stat.dev), ino:String(stat.ino), size:Number(stat.size), modified:String(stat.mtimeNs), changed:String(stat.ctimeNs)};
}
function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.modified === b.modified && a.changed === b.changed;
}
function sourceChanged() {
  return Object.assign(Error('Source changed; reopen it.'), {code:'CLEARWATER_SOURCE_CHANGED'});
}
async function checkedOriginal(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw Error('Choose a video file.');
  allowed(file);
  const actual = await fs.realpath(file);
  allowed(actual);
  const stat = await fs.lstat(actual, {bigint:true});
  if (!stat.isFile()) throw sourceChanged();
  return {actual, stat, identity:identity(stat)};
}
async function openOriginal(file, expected) {
  const checked = await checkedOriginal(file);
  if (expected && (checked.actual !== file || !sameIdentity(checked.identity, expected))) throw sourceChanged();
  if (!integer(checked.identity.size) || checked.identity.size > MAX_SOURCE_BYTES) throw Error('Video exceeds the 512 MiB import limit.');
  const handle = await fs.open(checked.actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat({bigint:true});
    if (!stat.isFile() || !sameIdentity(identity(stat), checked.identity)) throw sourceChanged();
    return {...checked, handle};
  } catch (error) {
    await handle.close();
    throw error;
  }
}
async function assertOriginal(original) {
  const current = await fs.lstat(original.actual, {bigint:true}).catch(() => null);
  const opened = await original.handle.stat({bigint:true});
  if (!current?.isFile() || !sameFile(opened, current) || !sameIdentity(identity(opened), original.identity)) throw sourceChanged();
}
async function fingerprintOriginal(file, isCancelled) {
  const original = await openOriginal(file);
  try {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of original.handle.createReadStream({autoClose:false, highWaterMark:MAX_CHUNK})) {
      if (isCancelled()) throw Error('Video selection cancelled.');
      size += chunk.byteLength;
      if (size > original.identity.size) throw sourceChanged();
      hash.update(chunk);
    }
    if (isCancelled()) throw Error('Video selection cancelled.');
    await assertOriginal(original);
    if (size !== original.identity.size) throw sourceChanged();
    return {file:original.actual, identity:original.identity, hash:hash.digest('hex')};
  } finally { await original.handle.close(); }
}
async function originalStatus(file, expected) {
  try {
    const current = await checkedOriginal(file);
    return current.actual === file && sameIdentity(current.identity, expected) ? 'ready' : 'changed';
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'changed';
  }
}
async function createFileIO({tempRoot = os.tmpdir(), retainFinalized = true} = {}) {
  allowed(tempRoot);
  tempRoot = await fs.realpath(tempRoot);
  allowed(tempRoot);
  const root = await fs.mkdtemp(path.join(tempRoot, 'clearwater-desktop-'));
  const handles = new Map();
  const get = token => { const entry = handles.get(token); if (!entry) throw Error('File handle is closed.'); return entry; };
  const describe = (token, entry) => ({token, size:entry.size, ...(entry.source ? {name:entry.name, lastModified:Number(entry.identity.modified) / 1e6} : {})});
  async function discard(entry) {
    await entry.handle?.close();
    entry.handle = undefined;
    await fs.unlink(entry.file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  const api = {
    async openSource(file, expected, name = path.basename(file)) {
      if ([...handles.values()].filter(entry => entry.source).length >= MAX_SOURCES) throw Error('Too many video sources are open.');
      const original = await openOriginal(file, expected);
      const token = randomUUID();
      const entry = {...original, source:true, size:original.identity.size, name};
      handles.set(token, entry);
      return describe(token, entry);
    },
    async read({token, offset, length}) {
      const entry = get(token);
      if (!integer(offset) || !integer(length) || length > MAX_CHUNK || offset + length > entry.size) throw Error('Invalid read range.');
      if (entry.source) await assertOriginal(entry);
      const data = Buffer.alloc(length); let done = 0;
      const handle = entry.handle ?? await fs.open(entry.file, 'r');
      try {
        while (done < length) { const result = await handle.read(data, done, length-done, offset+done); if (!result.bytesRead) throw Error('Unexpected end of file.'); done += result.bytesRead; }
      } finally { if (!entry.handle) await handle.close(); }
      return new Uint8Array(data);
    },
    async createOutput() {
      const active = [...handles.values()].filter(entry => !entry.source && (!retainFinalized || !entry.finalized));
      if (active.length >= MAX_ACTIVE_OUTPUTS) throw Error('Save or discard a previous video export first.');
      const token = randomUUID(), file = path.join(root, token + '.partial');
      handles.set(token, {handle:await fs.open(file, 'wx+'), size:0, source:false, file, finalized:false});
      return {token};
    },
    async write({token, offset, data}) {
      const entry = get(token);
      if (entry.source || entry.finalized || !integer(offset) || !(data instanceof Uint8Array) || data.byteLength > MAX_CHUNK || !integer(offset+data.byteLength) || offset+data.byteLength>MAX_OUTPUT) throw Error('Invalid write.');
      let done = 0;
      while (done < data.byteLength) { const result = await entry.handle.write(data, done, data.byteLength-done, offset+done); if (!result.bytesWritten) throw Error('Disk write made no progress.'); done += result.bytesWritten; }
      entry.size = Math.max(entry.size, offset+data.byteLength); return {size:entry.size};
    },
    async finalize({token}) {
      const entry = get(token); if (entry.source || entry.finalized) throw Error('Invalid output.');
      await entry.handle.sync(); await entry.handle.close(); entry.handle = undefined;
      const destination = path.join(root, token+'.mp4'); await fs.rename(entry.file, destination);
      entry.file = destination; entry.finalized = true; return describe(token, entry);
    },
    async cancel({token}) {
      const entry = handles.get(token); if (!entry) return;
      if (entry.source || (entry.finalized && retainFinalized)) throw Error('Only an unfinished output can be cancelled.');
      await discard(entry);
      handles.delete(token);
    },
    async closeSource({token}) { const entry = get(token); if (!entry.source) throw Error('Invalid source.'); handles.delete(token); await entry.handle.close(); },
    canCleanup(action, token) {
      const entry = handles.get(token);
      if (action === 'closeSource') return entry?.source === true;
      return !!entry && !entry.source && (!retainFinalized || !entry.finalized);
    },
    isFinalized(token) { return get(token).finalized === true; },
    // Called only with the path supplied by the host's native Save As dialog.
    async saveOutput({token, destination, isCancelled = () => false}) {
      const entry = get(token);
      if (!entry.finalized) throw Error('The video export is unfinished.');
      if (!path.isAbsolute(destination) || path.extname(destination).toLowerCase() !== '.mp4' || path.basename(destination).includes(':')) throw Error('Choose an MP4 destination.');
      allowed(destination);
      const parent = await fs.realpath(path.dirname(destination));
      allowed(parent);
      const target = path.join(parent, path.basename(destination));
      allowed(target);
      const existing = await fs.lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (existing) throw Error('A file already exists at that destination. Choose a new name.');

      // Stage on the destination volume, then publish the complete file with an exclusive link.
      // Filesystems without hard links fail before the requested destination is created.
      const stage = await fs.mkdtemp(path.join(parent, '.clearwater-export-'));
      const stagedFile = path.join(stage, 'video.mp4');
      try {
        await fs.copyFile(entry.file, stagedFile, constants.COPYFILE_EXCL);
        const stagedHandle = await fs.open(stagedFile, 'r+');
        try { await stagedHandle.sync(); } finally { await stagedHandle.close(); }
        if (isCancelled()) return {status:'cancelled'};
        await fs.link(stagedFile, target);
      } finally {
        await fs.unlink(stagedFile).catch(() => {});
        await fs.rmdir(stage).catch(() => {});
      }
      // The published file is independent of the managed copy even if temporary cleanup fails.
      if (!retainFinalized) {
        try { await discard(entry); handles.delete(token); } catch { /* Retry cleanup when the session closes. */ }
      }
      return {status:'saved', name:path.basename(target)};
    },
    // Host-only diagnostics; never exposed through IPC.
    resultPath(token) { const entry=get(token); if (!entry.finalized) throw Error('Output unfinished.'); return entry.file; },
    async close() {
      for (const entry of handles.values()) {
        if (entry.source || (entry.finalized && retainFinalized)) await entry.handle?.close().catch(() => {});
        else await discard(entry).catch(() => {});
      }
      handles.clear();
      await fs.rmdir(root).catch(() => {});
    },
  };
  return api;
}
module.exports = {createFileIO, fingerprintOriginal, originalStatus, allowed, MAX_CHUNK, MAX_OUTPUT, MAX_SOURCE_BYTES};
