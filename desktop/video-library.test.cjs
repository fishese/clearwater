const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createFileIO} = require('./io.cjs');
const {createVideoLibrary} = require('./video-library.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'clearwater-video-library-test-'));
  const files = await createFileIO({tempRoot:root, retainFinalized:false});
  const profileRoot = path.join(root, 'app-profile');
  t.after(async () => {
    await files.close();
    await fs.rm(root, {recursive:true, force:true});
  });
  return {root, files, profileRoot};
}

test('desktop library persists opaque entries and edits; relink verifies every source byte', async t => {
  const {root, files, profileRoot} = await fixture(t);
  const start = () => createVideoLibrary({profileRoot, files});
  const original = path.join(root, 'original.mp4');
  const matching = path.join(root, 'relocated.mov');
  const mismatch = path.join(root, 'different.mp4');
  const source = Buffer.alloc(1024 * 1024 + 32, 0x61);
  await fs.writeFile(original, source);
  const first = await start();
  const added = await first.add(original);
  assert.equal(added.status, 'ready');
  assert.equal(added.name, 'original.mp4');
  assert.equal(added.size, source.length);
  assert.doesNotMatch(JSON.stringify(added), /[A-Za-z]:\\|file|hash|identity/);
  const recipe = {video:{engine:'balanced', warmth:12}};
  const thumbnail = 'data:image/jpeg;base64,/9j/2Q==';
  await first.update(added.id, JSON.stringify(recipe), thumbnail);
  assert.equal((await first.add(original)).id, added.id);
  assert.deepEqual((await first.add(original)).recipe, recipe);

  const restarted = await start();
  assert.equal((await restarted.list()).length, 1);
  assert.deepEqual((await restarted.list())[0].recipe, recipe);
  const opened = await restarted.open(added.id);
  assert.equal(opened.status, 'ready');
  assert.equal(opened.source.windowsLinkedLimits, process.platform === 'win32' ? true : undefined);
  assert.deepEqual(await files.read({...opened.source, offset:0, length:3}), new Uint8Array([97, 97, 97]));
  await files.closeSource(opened.source);
  await fs.rename(original, matching);
  assert.deepEqual(await restarted.open(added.id), {status:'missing'});
  const altered = Buffer.from(source);
  altered[altered.length - 1]++;
  await fs.writeFile(mismatch, altered);
  await assert.rejects(restarted.relink(added.id, mismatch), /does not match/);
  assert.equal((await restarted.list())[0].status, 'missing');
  const relinked = await restarted.relink(added.id, matching);
  assert.equal(relinked.id, added.id);
  assert.equal(relinked.name, 'relocated.mov');
  assert.deepEqual(relinked.recipe, recipe);
  assert.equal(relinked.thumbnail, thumbnail);
  await restarted.update(added.id, null);
  assert.equal((await restarted.list())[0].recipe, undefined);
  assert.equal((await restarted.list())[0].thumbnail, thumbnail);
  await restarted.forget(added.id);
  assert.deepEqual(await (await start()).list(), []);
  assert.deepEqual(await fs.readFile(matching), source);
  assert.deepEqual(await fs.readFile(mismatch), altered);
});

test('changed source, invalid metadata and corrupt manifest fail without losing saved data', async t => {
  const {root, files, profileRoot} = await fixture(t);
  const library = await createVideoLibrary({profileRoot, files});
  const original = path.join(root, 'original.mp4');
  await fs.writeFile(original, 'original contents');
  const added = await library.add(original);
  const manifest = path.join(profileRoot, 'video-library.json');
  const before = await fs.readFile(manifest);
  await assert.rejects(library.update(added.id, JSON.stringify({text:'a'.repeat(64 * 1024)})), /too large/);
  await assert.rejects(library.update(added.id, '["not a recipe"]'), /Invalid video recipe/);
  await assert.rejects(library.update(added.id, undefined, 'https://example.com/thumbnail'), /Invalid video thumbnail/);
  assert.deepEqual(await fs.readFile(manifest), before);
  await fs.writeFile(original, 'modified contents');
  assert.equal((await library.list())[0].status, 'changed');
  assert.deepEqual(await library.open(added.id), {status:'changed'});

  const corrupt = '{"version":1,"entries":';
  await fs.writeFile(manifest, corrupt);
  const restarted = await createVideoLibrary({profileRoot, files});
  await assert.rejects(restarted.list(), /could not be loaded/);
  await assert.rejects(restarted.clear(), /could not be loaded/);
  assert.equal(await fs.readFile(manifest, 'utf8'), corrupt);
  assert.equal(await fs.readFile(original, 'utf8'), 'modified contents');
});
