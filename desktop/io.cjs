// Main-process only. Opaque handles never give the renderer filesystem authority.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const MAX_CHUNK = 1024 * 1024;
const MAX_OUTPUT = 16 * 1024 * 1024 * 1024;
function integer(value) { return Number.isSafeInteger(value) && value >= 0; }
function allowed(file) {
  const resolved = path.resolve(file).replaceAll('/', '\\').toLowerCase();
  if (/^z:/.test(resolved) || ['d:\\private', 'd:\\privatedata', 'd:\\keystores'].some(root => resolved === root || resolved.startsWith(root + '\\'))) throw Error('Restricted source location.');
}
async function createFileIO({tempRoot = os.tmpdir()} = {}) {
  const root = await fs.mkdtemp(path.join(tempRoot, 'clearwater-desktop-'));
  const handles = new Map();
  const get = token => { const entry = handles.get(token); if (!entry) throw Error('File handle is closed.'); return entry; };
  const describe = (token, entry) => ({token, size:entry.size, ...(entry.name ? {name:entry.name} : {})});
  const api = {
    async openSource(file) {
      allowed(file); const actual = await fs.realpath(file); allowed(actual);
      const handle = await fs.open(actual, 'r');
      try { const stat = await handle.stat(); if (!stat.isFile()) throw Error('Choose a regular file.');
        const token = randomUUID(), entry = {handle, size:stat.size, source:true, name:path.basename(actual), actual, mtime:stat.mtimeMs};
        handles.set(token, entry); return describe(token, entry);
      } catch(error) { await handle.close(); throw error; }
    },
    async read({token, offset, length}) {
      const entry = get(token);
      if (!integer(offset) || !integer(length) || length > MAX_CHUNK || offset + length > entry.size) throw Error('Invalid read range.');
      if (entry.source) { const stat = await entry.handle.stat(); if (stat.size !== entry.size || stat.mtimeMs !== entry.mtime) throw Error('Source changed; reopen it.'); }
      const data = Buffer.alloc(length); let done = 0;
      while (done < length) { const result = await entry.handle.read(data, done, length-done, offset+done); if (!result.bytesRead) throw Error('Unexpected end of file.'); done += result.bytesRead; }
      return new Uint8Array(data);
    },
    async createOutput() {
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
      if (entry.source || entry.finalized) throw Error('Only an unfinished output can be cancelled.');
      handles.delete(token); await entry.handle?.close(); await fs.unlink(entry.file);
    },
    async closeSource({token}) { const entry = get(token); if (!entry.source) throw Error('Invalid source.'); handles.delete(token); await entry.handle.close(); },
    // Host-only diagnostics; never exposed through IPC.
    resultPath(token) { const entry=get(token); if (!entry.finalized) throw Error('Output unfinished.'); return entry.file; },
    async close() { for (const entry of handles.values()) { await entry.handle?.close(); if (!entry.source && !entry.finalized) await fs.unlink(entry.file).catch(()=>{}); } handles.clear(); },
  };
  return api;
}
module.exports = {createFileIO, MAX_CHUNK, MAX_OUTPUT};
