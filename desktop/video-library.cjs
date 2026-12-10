const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {fingerprintOriginal, originalStatus, allowed, MAX_SOURCE_BYTES, MAX_WINDOWS_LINKED_SOURCE_BYTES} = require('./io.cjs');

const VERSION = 1;
const MAX_VIDEOS = 100;
const MAX_EDIT_BYTES = 64 * 1024;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const VIDEO_EXTENSION = /\.(mp4|mov)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const windowsLinkedLimits = process.platform === 'win32';
const MAX_LINKED_SOURCE_BYTES = windowsLinkedLimits ? MAX_WINDOWS_LINKED_SOURCE_BYTES : MAX_SOURCE_BYTES;

function validateRecipe(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) throw Error('Invalid video recipe.');
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_EDIT_BYTES) throw Error('Video recipe is too large.');
  return value;
}

function decodeRecipe(text) {
  if (text === null || text === undefined) return text;
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_EDIT_BYTES) throw Error('Video recipe is too large.');
  let value;
  try { value = JSON.parse(text); } catch { throw Error('Invalid video recipe.'); }
  return validateRecipe(value);
}

function validateThumbnail(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'string' || value.length > MAX_EDIT_BYTES || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) throw Error('Invalid video thumbnail.');
  return value;
}

function validateEntry(entry) {
  if (!entry || !UUID.test(entry.id) || typeof entry.file !== 'string' || entry.file.length > 32768 || !path.isAbsolute(entry.file)
      || typeof entry.name !== 'string' || entry.name.length > 512 || /[\\/\x00]/.test(entry.name) || !VIDEO_EXTENSION.test(entry.name)
      || !/^[0-9a-f]{64}$/.test(entry.hash) || !Number.isSafeInteger(entry.addedAt) || entry.addedAt < 0) throw Error('Invalid desktop video library entry.');
  const {identity} = entry;
  if (!identity || !Number.isSafeInteger(identity.size) || identity.size < 0 || identity.size > MAX_WINDOWS_LINKED_SOURCE_BYTES
      || ![identity.dev, identity.ino, identity.modified, identity.changed].every(value => typeof value === 'string' && /^-?\d{1,25}$/.test(value))) throw Error('Invalid desktop video source identity.');
  if (entry.recipe !== undefined) validateRecipe(entry.recipe);
  validateThumbnail(entry.thumbnail);
}

async function readManifest(file) {
  let named;
  try { named = await fs.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return new Map(); throw error; }
  if (!named.isFile()) throw Error('Invalid desktop video library.');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== named.dev || stat.ino !== named.ino || stat.size <= 0 || stat.size > MAX_MANIFEST_BYTES) throw Error('Invalid desktop video library.');
    const data = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < data.length) {
      const {bytesRead} = await handle.read(data, size, data.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== stat.size) throw Error('Desktop video library changed while loading.');
    const manifest = JSON.parse(data.subarray(0, size).toString('utf8'));
    if (manifest?.version !== VERSION || !Array.isArray(manifest.entries) || manifest.entries.length > MAX_VIDEOS) throw Error('Unsupported desktop video library.');
    const entries = new Map();
    for (const entry of manifest.entries) {
      validateEntry(entry);
      if (entries.has(entry.id)) throw Error('Duplicate desktop video entry.');
      entries.set(entry.id, entry);
    }
    return entries;
  } finally { await handle.close(); }
}

async function persistManifest(file, entries, isCancelled) {
  const source = JSON.stringify({version:VERSION, entries:[...entries.values()]});
  if (Buffer.byteLength(source) > MAX_MANIFEST_BYTES) throw Error('Desktop video library is full.');
  const staging = path.join(path.dirname(file), '.video-library-' + randomUUID() + '.tmp');
  const handle = await fs.open(staging, 'wx', 0o600);
  try {
    try { await handle.writeFile(source, 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    if (isCancelled()) throw Error('Video library operation cancelled.');
    await fs.rename(staging, file);
  } finally { await fs.unlink(staging).catch(() => {}); }
}

async function createVideoLibrary({profileRoot, files, isCancelled = () => false}) {
  allowed(profileRoot);
  const root = await fs.realpath(profileRoot).catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    const parent = await fs.realpath(path.dirname(profileRoot));
    allowed(parent);
    const created = path.join(parent, path.basename(profileRoot));
    await fs.mkdir(created);
    return fs.realpath(created);
  });
  allowed(root);
  const manifestFile = path.join(root, 'video-library.json');
  // A missing manifest starts an empty library. A damaged manifest is never replaced.
  let entries;
  async function load() {
    if (!entries) {
      try { entries = await readManifest(manifestFile); }
      catch { throw Error('The desktop video library could not be loaded. Its data was preserved.'); }
    }
  }
  function get(id) {
    const entry = entries.get(id);
    if (!entry) throw Error('Desktop video entry was not found.');
    return entry;
  }
  function describe(entry, status) {
    const {id, name, identity, addedAt, recipe, thumbnail} = entry;
    return {id, name, size:identity.size, lastModified:Number(identity.modified) / 1e6, addedAt, status, recipe, thumbnail};
  }
  async function commit(update) {
    if (isCancelled()) throw Error('Video library operation cancelled.');
    await persistManifest(manifestFile, update, isCancelled);
    entries = update;
  }
  async function set(entry) {
    validateEntry(entry);
    const update = new Map(entries);
    update.set(entry.id, entry);
    await commit(update);
  }
  return {
    async list() {
      await load();
      const list = [...entries.values()];
      const result = [];
      for (let offset = 0; offset < list.length; offset += 4) {
        const group = list.slice(offset, offset + 4);
        result.push(...await Promise.all(group.map(async entry => describe(entry, await originalStatus(entry.file, entry.identity)))));
      }
      return result;
    },
    async add(file) {
      await load();
      const ref = await fingerprintOriginal(file, isCancelled, MAX_LINKED_SOURCE_BYTES);
      const existing = [...entries.values()].find(entry => entry.file === ref.file && entry.hash === ref.hash);
      if (existing && await originalStatus(existing.file, existing.identity) === 'ready') return describe(existing, 'ready');
      if (!existing && entries.size >= MAX_VIDEOS) throw Error('Desktop video library is full.');
      const entry = {id:randomUUID(), addedAt:Date.now(), ...existing, ...ref, name:path.basename(file)};
      await set(entry);
      return describe(entry, 'ready');
    },
    async open(id) {
      await load();
      const entry = get(id);
      try {
        const source = await files.openSource(entry.file, entry.identity, entry.name, MAX_LINKED_SOURCE_BYTES);
        return {status:'ready', source:windowsLinkedLimits ? {...source, windowsLinkedLimits} : source};
      } catch (error) {
        const status = await originalStatus(entry.file, entry.identity);
        if (status !== 'ready') return {status};
        if (error.code === 'CLEARWATER_SOURCE_CHANGED') return {status:'changed'};
        throw error;
      }
    },
    async relink(id, file) {
      await load();
      const old = get(id);
      const ref = await fingerprintOriginal(file, isCancelled, MAX_LINKED_SOURCE_BYTES);
      if (ref.identity.size !== old.identity.size || ref.hash !== old.hash) throw Error('The selected video does not match the original.');
      const entry = {...old, ...ref, name:path.basename(file)};
      await set(entry);
      return describe(entry, 'ready');
    },
    async update(id, recipeJson, thumbnail) {
      await load();
      const entry = {...get(id)};
      const recipe = decodeRecipe(recipeJson);
      const validatedThumbnail = validateThumbnail(thumbnail);
      if (recipe !== undefined) entry.recipe = recipe ?? undefined;
      if (validatedThumbnail !== undefined) entry.thumbnail = validatedThumbnail ?? undefined;
      await set(entry);
      return describe(entry, await originalStatus(entry.file, entry.identity));
    },
    async forget(id) {
      await load();
      if (!entries.has(id)) return;
      const update = new Map(entries);
      update.delete(id);
      await commit(update);
    },
    async clear() {
      await load();
      if (entries.size) await commit(new Map());
    },
  };
}

module.exports = {createVideoLibrary, VIDEO_EXTENSION};
