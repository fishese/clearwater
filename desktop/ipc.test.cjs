const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {installFileIO} = require('./ipc.cjs');

async function openBridge(t, dialog) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'clearwater-ipc-test-'));
  const window = new EventEmitter();
  const contents = Object.assign(new EventEmitter(), {mainFrame:{url:'clearwater://app/'}});
  window.webContents = contents;
  let handler;
  const ipcMain = {
    handle(channel, callback) { assert.equal(channel, 'clearwater:files'); handler = callback; },
    removeHandler(channel) { assert.equal(channel, 'clearwater:files'); handler = undefined; },
  };
  const bridge = await installFileIO({ipcMain, dialog, window, tempRoot});
  t.after(async () => {
    await bridge.close();
    await fs.rm(tempRoot, {recursive:true, force:true});
  });
  return {
    frame:contents.mainFrame,
    tempRoot,
    invoke(action, args, event = {sender:contents, senderFrame:contents.mainFrame}) {
      return handler(event, action, args);
    },
  };
}

test('only trusted frames can use tokens, and Save As uses the native selection', async t => {
  let selectedSource;
  let selectedDestination;
  const bridge = await openBridge(t, {
    async showOpenDialog(_window, options) {
      assert.deepEqual(options.filters[0].extensions, ['mp4', 'mov']);
      return selectedSource ? {canceled:false, filePaths:[selectedSource]} : {canceled:true};
    },
    async showSaveDialog(_window, options) {
      assert.equal(options.defaultPath, '_outside_Movie.mp4');
      return selectedDestination ? {canceled:false, filePath:selectedDestination} : {canceled:true};
    },
  });
  await assert.rejects(bridge.invoke('pickSource', undefined, {sender:{}, senderFrame:bridge.frame}), /Unauthorized/);
  bridge.frame.url = 'clearwater://app/another-page';
  await assert.rejects(bridge.invoke('pickSource'), /Unauthorized/);
  bridge.frame.url = 'clearwater://app/#about';
  assert.equal(await bridge.invoke('pickSource'), null);
  selectedSource = path.join(bridge.tempRoot, 'bad.webm');
  await assert.rejects(bridge.invoke('pickSource'), /MP4 or MOV/);
  selectedSource = path.join(bridge.tempRoot, 'original.mov');
  await fs.writeFile(selectedSource, 'original');
  const source = await bridge.invoke('pickSource');
  assert.equal(source.name, 'original.mov');
  assert.equal(source.size, 8);
  assert.equal(typeof source.lastModified, 'number');
  bridge.frame.url = 'clearwater://app/desktop-feasibility.html';
  await assert.rejects(bridge.invoke('read', {...source, offset:0, length:1}), /closed/);
  await assert.rejects(bridge.invoke('saveOutput', source), /Unknown/);
  bridge.frame.url = 'clearwater://app/';
  const output = await bridge.invoke('createOutput');
  await bridge.invoke('write', {...output, offset:0, data:Buffer.from('restored')});
  await bridge.invoke('finalize', output);
  const saveArgs = {...output, suggestedName:'../outside/Movie.mp4', destination:selectedSource};
  assert.deepEqual(await bridge.invoke('saveOutput', saveArgs), {status:'cancelled'});
  selectedDestination = path.join(bridge.tempRoot, 'edited.mp4');
  assert.deepEqual(await bridge.invoke('saveOutput', saveArgs), {status:'saved', name:'edited.mp4'});
  assert.equal(await fs.readFile(selectedSource, 'utf8'), 'original');
  assert.equal(await fs.readFile(selectedDestination, 'utf8'), 'restored');
});

test('video library bridge accepts dialog-selected files only and is scoped to the editor', async t => {
  let selectedSource;
  const bridge = await openBridge(t, {
    async showOpenDialog() {
      return selectedSource ? {canceled:false, filePaths:[selectedSource]} : {canceled:true};
    },
  });
  selectedSource = path.join(bridge.tempRoot, 'original.mp4');
  await fs.writeFile(selectedSource, 'original');
  const entry = await bridge.invoke('pickVideo', {file:'not-used.mp4'});
  assert.equal(entry.name, 'original.mp4');
  assert.equal((await bridge.invoke('listVideos'))[0].id, entry.id);
  bridge.frame.url = 'clearwater://app/desktop-feasibility.html';
  await assert.rejects(bridge.invoke('listVideos'), /Unknown/);
  await assert.rejects(bridge.invoke('openVideo', entry), /Unknown/);
  bridge.frame.url = 'clearwater://app/';
  const opened = await bridge.invoke('openVideo', entry);
  assert.equal(opened.status, 'ready');
  await bridge.invoke('closeSource', opened.source);
  selectedSource = undefined;
  assert.equal(await bridge.invoke('relinkVideo', entry), null);
  assert.equal((await bridge.invoke('listVideos'))[0].id, entry.id);
  await bridge.invoke('clearVideos');
  assert.deepEqual(await bridge.invoke('listVideos'), []);
  assert.equal(await fs.readFile(path.join(bridge.tempRoot, 'original.mp4'), 'utf8'), 'original');
});

test('output cleanup proceeds when every ordinary IPC slot is occupied', async t => {
  const heldDialog = Promise.withResolvers();
  const bridge = await openBridge(t, {showOpenDialog:() => heldDialog.promise});
  const output = await bridge.invoke('createOutput');
  const dialog = bridge.invoke('pickSource');
  const reads = Array.from({length:3}, () => bridge.invoke('read', {...output, offset:0, length:0}));
  const cleanup = bridge.invoke('cancel', output);
  const repeated = bridge.invoke('cancel', output);
  let released;
  try {
    await assert.rejects(bridge.invoke('createOutput'), /queue is full/);
  } finally {
    heldDialog.resolve({canceled:true});
    released = await Promise.allSettled([dialog, ...reads, cleanup, repeated]);
  }
  assert.ok(released.every(operation => operation.status === 'fulfilled'));
  await assert.rejects(bridge.invoke('read', {...output, offset:0, length:0}), /closed/);
});

for (const operation of ['write', 'sync']) {
  test(`cancel queued during an active ${operation} releases the partial before retry`, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const open = fs.open;
    const mock = t.mock.method(fs, 'open', async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith('.partial')) {
        const original = handle[operation].bind(handle);
        t.mock.method(handle, operation, async (...methodArgs) => {
          entered.resolve();
          await release.promise;
          return original(...methodArgs);
        });
      }
      return handle;
    });
    const bridge = await openBridge(t, {});
    const output = await bridge.invoke('createOutput');
    if (operation === 'sync') await bridge.invoke('write', {...output, offset:0, data:Buffer.from('partial')});
    const active = operation === 'sync' ? bridge.invoke('finalize', output) : bridge.invoke('write', {...output, offset:0, data:Buffer.from('partial')});
    // Attach handlers immediately; finalization intentionally rejects when the host sees cancellation.
    const settled = Promise.allSettled([active]);
    await entered.promise;
    const cancelled = bridge.invoke('cancel', output);
    release.resolve();
    const [result] = await settled;
    await cancelled;
    if (operation === 'sync') {
      assert.equal(result.status, 'rejected');
      assert.match(result.reason.message, /cancelled/);
    } else assert.equal(result.status, 'fulfilled');
    mock.mock.restore();
    await assert.rejects(bridge.invoke('read', {...output, offset:0, length:0}), /closed/);
    const retry = await bridge.invoke('createOutput');
    await bridge.invoke('write', {...retry, offset:0, data:Buffer.from('retry')});
    await bridge.invoke('finalize', retry);
    await bridge.invoke('cancel', retry);
  });
}

test('Save As faults expose safe messages and retain the same finalized token', async t => {
  let destination;
  const bridge = await openBridge(t, {showSaveDialog:async () => ({canceled:false, filePath:destination})});
  destination = path.join(bridge.tempRoot, 'saved.mp4');
  const output = await bridge.invoke('createOutput');
  await bridge.invoke('write', {...output, offset:0, data:Buffer.from('completed')});
  await bridge.invoke('finalize', output);
  for (const [code, message] of [['ENOSPC', /not enough disk space/], ['EDQUOT', /not enough disk space/], ['ENODEV', /no longer available/], ['EACCES', /does not permit/]]) {
    const copy = t.mock.method(fs, 'copyFile', async () => {throw Object.assign(Error('SENSITIVE_SYNTHETIC_PATH'), {code});});
    await assert.rejects(bridge.invoke('saveOutput', output), error => message.test(error.message) && !error.message.includes('SENSITIVE_SYNTHETIC_PATH'));
    copy.mock.restore();
    assert.equal(Buffer.from(await bridge.invoke('read', {...output, offset:0, length:9})).toString(), 'completed');
  }
  assert.deepEqual(await bridge.invoke('saveOutput', output), {status:'saved', name:'saved.mp4'});
  assert.equal(await fs.readFile(destination, 'utf8'), 'completed');
});
