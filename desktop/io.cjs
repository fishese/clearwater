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
const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
// Keep in sync with WINDOWS_LINKED_VIDEO_LIMITS in editor/src/core/platform-limits.ts.
const MAX_WINDOWS_LINKED_SOURCE_BYTES = 1024 * 1024 * 1024;
const SAME_VOLUME_LINK_THRESHOLD = 64 * 1024 * 1024;
const NON_HARDLINK_CODES = new Set(['EOPNOTSUPP', 'ENOTSUP', 'EMLINK', 'EXDEV']);
function integer(value) { return Number.isSafeInteger(value) && value >= 0; }
function allowed(file) {
  const resolved = path.resolve(file).replaceAll('/', '\\').toLowerCase();
  const local = resolved.startsWith('\\\\?\\') ? resolved.slice(4) : resolved;
  if (resolved.startsWith('\\\\.\\') || /^\\\\\?\\device\\/i.test(resolved)) throw Error('Restricted file location.');
  const extra = process.env.CLEARWATER_RESTRICTED_PATHS;
  if (extra) {
    for (const raw of extra.split(';').map(entry => entry.trim().replaceAll('/', '\\').toLowerCase()).filter(Boolean)) {
      if (local === raw || local.startsWith(raw + '\\')) throw Error('Restricted file location.');
    }
  }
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
async function openOriginal(file, expected, maxBytes = MAX_SOURCE_BYTES) {
  const checked = await checkedOriginal(file);
  if (expected && (checked.actual !== file || !sameIdentity(checked.identity, expected))) throw sourceChanged();
  const size = checked.identity.size;
  if (!integer(size) || size > maxBytes) throw Error(`cw-limit/too-large/bytes/${size}/${maxBytes}`);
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
async function fingerprintOriginal(file, isCancelled, maxBytes) {
  const original = await openOriginal(file, undefined, maxBytes);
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
async function cleanupStaleTempDirs(tempRoot) {
  let entries;
  try { entries = await fs.readdir(tempRoot, {withFileTypes:true}); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('clearwater-desktop-')) continue;
    const dir = path.join(tempRoot, entry.name);
    try {
      const files = await fs.readdir(dir, {withFileTypes:true});
      for (const file of files) {
        if (file.isFile() && /\.(?:partial|mp4)$/i.test(file.name)) {
          await fs.unlink(path.join(dir, file.name)).catch(() => {});
        }
      }
      await fs.rmdir(dir).catch(() => {});
    } catch { /* Ignore entries that cannot be inspected. */ }
  }
}
async function exclusiveStreamCopy(sourceFile, targetFile, isCancelled) {
  const out = await fs.open(targetFile, 'wx');
  let completed = false;
  try {
    const input = await fs.open(sourceFile, 'r');
    try {
      const buffer = Buffer.allocUnsafe(MAX_CHUNK);
      let position = 0;
      while (true) {
        if (isCancelled()) return {status:'cancelled'};
        const {bytesRead} = await input.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        let written = 0;
        while (written < bytesRead) {
          const result = await out.write(buffer, written, bytesRead - written, position + written);
          if (!result.bytesWritten) throw Error('Disk write made no progress.');
          written += result.bytesWritten;
        }
        position += bytesRead;
      }
    } finally {
      await input.close();
    }
    if (isCancelled()) return {status:'cancelled'};
    await out.sync();
    completed = true;
    return {status:'saved'};
  } finally {
    await out.close().catch(() => {});
    if (!completed) await fs.unlink(targetFile).catch(() => {});
  }
}
async function createFileIO({tempRoot = os.tmpdir(), retainFinalized = true, cleanupStale = false} = {}) {
  allowed(tempRoot);
  await fs.mkdir(tempRoot, {recursive:true});
  tempRoot = await fs.realpath(tempRoot);
  allowed(tempRoot);
  if (cleanupStale) await cleanupStaleTempDirs(tempRoot);
  const root = await fs.mkdtemp(path.join(tempRoot, 'clearwater-desktop-'));
  const handles = new Map();
  const staging = new Map();
  const get = token => { const entry = handles.get(token); if (!entry) throw Error('File handle is closed.'); return entry; };
  const describe = (token, entry) => ({token, size:entry.size, ...(entry.source ? {name:entry.name, lastModified:Number(entry.identity.modified) / 1e6} : {})});
  async function discard(entry) {
    await entry.handle?.close();
    entry.handle = undefined;
    await fs.unlink(entry.file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  async function cleanStage(stage) {
    const original = staging.get(stage);
    try {
      const current = await fs.lstat(stage, {bigint:true});
      if (current.isDirectory() && sameFile(current, original)) {
        await fs.unlink(path.join(stage, 'video.mp4')).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        await fs.rmdir(stage);
      }
      staging.delete(stage);
    } catch { /* Retry if the destination becomes available again during this session. */ }
  }
  const api = {
    async openSource(file, expected, name = path.basename(file), maxBytes) {
      if ([...handles.values()].filter(entry => entry.source).length >= MAX_SOURCES) throw Error('Too many video sources are open.');
      const original = await openOriginal(file, expected, maxBytes);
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
    async finalize({token, isCancelled = () => false}) {
      const entry = get(token); if (entry.source || entry.finalized) throw Error('Invalid output.');
      const check = () => { if (isCancelled()) throw Error('Export cancelled.'); };
      check();
      await entry.handle.sync();
      check();
      await entry.handle.close();
      entry.handle = undefined;
      check();
      const destination = path.join(root, token+'.mp4'); await fs.rename(entry.file, destination);
      entry.file = destination;
      check();
      entry.finalized = true;
      return describe(token, entry);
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
      if (isCancelled()) return {status:'cancelled'};
      if (!path.isAbsolute(destination) || path.extname(destination).toLowerCase() !== '.mp4' || path.basename(destination).includes(':')) throw Error('Choose an MP4 destination.');
      allowed(destination);
      const parent = await fs.realpath(path.dirname(destination));
      allowed(parent);
      for (const stage of staging.keys()) if (path.dirname(stage) === parent) await cleanStage(stage);
      const target = path.join(parent, path.basename(destination));
      allowed(target);
      const existing = await fs.lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (existing) throw Error('A file already exists at that destination. Choose a new name.');
      if (isCancelled()) return {status:'cancelled'};

      // For large outputs on the same volume, try a zero-copy exclusive hard link first.
      if (!retainFinalized && entry.size >= SAME_VOLUME_LINK_THRESHOLD) {
        try {
          const [rootStat, parentStat] = await Promise.all([fs.stat(root, {bigint:true}), fs.stat(parent, {bigint:true})]);
          if (rootStat.dev === parentStat.dev) {
            await fs.link(entry.file, target);
            try { await discard(entry); handles.delete(token); } catch { /* Retry cleanup when the session closes. */ }
            return {status:'saved', name:path.basename(target)};
          }
        } catch (error) {
          if (error.code === 'EEXIST') throw error;
          // Fall through to staged copy / exclusive-create fallback if hard-linking is unavailable.
        }
      }

      // Stage on the destination volume, then publish the complete file with an exclusive link.
      // When the destination filesystem does not support hard links (e.g. exFAT/FAT32 SD cards),
      // fall back to atomic exclusive-create (O_CREAT|O_EXCL) copy so existing files are never overwritten.
      const stage = await fs.mkdtemp(path.join(parent, '.clearwater-export-'));
      const stagedFile = path.join(stage, 'video.mp4');
      let needsExclusiveFallback = false;
      try {
        staging.set(stage, await fs.lstat(stage, {bigint:true}));
        if (isCancelled()) return {status:'cancelled'};
        await fs.copyFile(entry.file, stagedFile, constants.COPYFILE_EXCL);
        if (isCancelled()) return {status:'cancelled'};
        const stagedHandle = await fs.open(stagedFile, 'r+');
        try { await stagedHandle.sync(); } finally { await stagedHandle.close(); }
        if (isCancelled()) return {status:'cancelled'};
        try {
          await fs.link(stagedFile, target);
        } catch (linkError) {
          if (!NON_HARDLINK_CODES.has(linkError.code)) throw linkError;
          needsExclusiveFallback = true;
        }
      } finally {
        if (staging.has(stage)) await cleanStage(stage);
        else await fs.rmdir(stage).catch(() => {});
      }
      if (needsExclusiveFallback) {
        const fallbackResult = await exclusiveStreamCopy(entry.file, target, isCancelled);
        if (fallbackResult.status === 'cancelled') return {status:'cancelled'};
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
      for (const stage of staging.keys()) await cleanStage(stage);
      await fs.rmdir(root).catch(() => {});
    },
  };
  return api;
}
module.exports = {createFileIO, cleanupStaleTempDirs, fingerprintOriginal, originalStatus, allowed, MAX_CHUNK, MAX_OUTPUT, MAX_SOURCE_BYTES, MAX_WINDOWS_LINKED_SOURCE_BYTES};
