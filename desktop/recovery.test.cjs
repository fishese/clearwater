const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createFileIO} = require('./io.cjs');

async function setup(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'clearwater-recovery-test-'));
  const io = await createFileIO({tempRoot:base, retainFinalized:false});
  t.after(async () => {
    t.mock.restoreAll();
    await io.close();
    assert.equal(path.dirname(base), path.resolve(os.tmpdir()));
    assert.ok(path.basename(base).startsWith('clearwater-recovery-test-'));
    await fs.rm(base, {recursive:true, force:true});
  });
  return {base, io};
}
async function ready(io) {
  const out = await io.createOutput();
  await io.write({...out, offset:0, data:Buffer.from('complete video')});
  await io.finalize(out);
  return out;
}
const fault = code => Object.assign(Error('Synthetic filesystem fault'), {code});

for (const code of ['ENOSPC', 'ENODEV']) {
  test(`Save As ${code} preserves finalized output for a new destination and cleans staging`, async t => {
    const {base, io} = await setup(t);
    const out = await ready(io);
    const temporary = io.resultPath(out.token);
    const destination = path.join(base, 'failed.mp4');
    const original = fs.copyFile;
    const mock = t.mock.method(fs, 'copyFile', async (...args) => {
      await fs.writeFile(args[1], 'incomplete');
      throw fault(code);
    });
    await assert.rejects(io.saveOutput({...out, destination}), {code});
    mock.mock.restore();
    assert.equal(fs.copyFile, original);
    await assert.rejects(fs.stat(destination), {code:'ENOENT'});
    assert.equal(await fs.readFile(temporary, 'utf8'), 'complete video');
    assert.deepEqual((await fs.readdir(base)).filter(name => name.startsWith('.clearwater-export-')), []);
    assert.deepEqual(await io.saveOutput({...out, destination:path.join(base, 'retry.mp4')}), {status:'saved', name:'retry.mp4'});
    assert.equal(await fs.readFile(path.join(base, 'retry.mp4'), 'utf8'), 'complete video');
  });
}

test('Save As falls back to exclusive-create copy when hard links are unsupported (e.g. exFAT/SD cards)', async t => {
  const {base, io} = await setup(t);
  const out = await ready(io);
  const destination = path.join(base, 'exfat-saved.mp4');
  const mock = t.mock.method(fs, 'link', async () => { throw fault('EOPNOTSUPP'); });
  assert.deepEqual(await io.saveOutput({...out, destination}), {status:'saved', name:'exfat-saved.mp4'});
  mock.mock.restore();
  assert.equal(await fs.readFile(destination, 'utf8'), 'complete video');
  assert.deepEqual((await fs.readdir(base)).filter(name => name.startsWith('.clearwater-export-')), []);
});

test('Save As non-hardlink fallback still refuses to overwrite a concurrent collision', async t => {
  const {base, io} = await setup(t);
  const out = await ready(io);
  const destination = path.join(base, 'collision.mp4');
  const mock = t.mock.method(fs, 'link', async (_staged, target) => {
    await fs.writeFile(target, 'existing-concurrent', {flag:'wx'});
    throw fault('EOPNOTSUPP');
  });
  await assert.rejects(io.saveOutput({...out, destination}), {code:'EEXIST'});
  mock.mock.restore();
  assert.equal(await fs.readFile(destination, 'utf8'), 'existing-concurrent');
});

test('cancel during destination copy publishes nothing and leaves a retryable result', async t => {
  const {base, io} = await setup(t);
  const out = await ready(io);
  const copy = fs.copyFile;
  let cancelled = false;
  const mock = t.mock.method(fs, 'copyFile', async (...args) => {
    await copy(...args);
    cancelled = true;
  });
  const destination = path.join(base, 'cancelled.mp4');
  assert.deepEqual(await io.saveOutput({...out, destination, isCancelled:() => cancelled}), {status:'cancelled'});
  mock.mock.restore();
  await assert.rejects(fs.stat(destination), {code:'ENOENT'});
  assert.deepEqual((await fs.readdir(base)).filter(name => name.startsWith('.clearwater-export-')), []);
  assert.deepEqual(await io.saveOutput({...out, destination}), {status:'saved', name:'cancelled.mp4'});
});

test('temporarily unavailable staging cleanup retries on the next Save As', async t => {
  const {base, io} = await setup(t);
  const out = await ready(io);
  const unlink = fs.unlink;
  const unavailable = t.mock.method(fs, 'unlink', async file => {
    if (path.basename(file) === 'video.mp4') throw fault('ENODEV');
    return unlink(file);
  });
  const copy = t.mock.method(fs, 'copyFile', async (_source, destination) => {
    await fs.writeFile(destination, 'partial');
    throw fault('ENOSPC');
  });
  await assert.rejects(io.saveOutput({...out, destination:path.join(base, 'failed.mp4')}), {code:'ENOSPC'});
  assert.equal((await fs.readdir(base)).filter(name => name.startsWith('.clearwater-export-')).length, 1);
  unavailable.mock.restore();
  copy.mock.restore();
  await io.saveOutput({...out, destination:path.join(base, 'retry.mp4')});
  assert.deepEqual((await fs.readdir(base)).filter(name => name.startsWith('.clearwater-export-')), []);
});

for (const boundary of ['sync', 'close', 'rename']) {
  test(`cancel during finalization ${boundary} removes its output and allows a fresh export`, async t => {
    const {base, io} = await setup(t);
    let cancelled = false;
    const open = fs.open;
    const openMock = t.mock.method(fs, 'open', async (...args) => {
      const handle = await open(...args);
      if (boundary !== 'rename' && String(args[0]).endsWith('.partial')) {
        const original = handle[boundary].bind(handle);
        t.mock.method(handle, boundary, async (...methodArgs) => {
          const result = await original(...methodArgs);
          cancelled = true;
          return result;
        });
      }
      return handle;
    });
    const rename = fs.rename;
    const renameMock = boundary === 'rename' && t.mock.method(fs, 'rename', async (...args) => {
      await rename(...args);
      cancelled = true;
    });
    const out = await io.createOutput();
    await io.write({...out, offset:0, data:Buffer.from('partial')});
    await assert.rejects(io.finalize({...out, isCancelled:() => cancelled}), /cancelled/);
    await io.cancel(out);
    openMock.mock.restore();
    if (renameMock) renameMock.mock.restore();
    const managed = (await fs.readdir(base)).find(name => name.startsWith('clearwater-desktop-'));
    assert.deepEqual(await fs.readdir(path.join(base, managed)), []);
    const retry = await ready(io);
    await io.cancel(retry);
  });
}

test('disk full after a partial positioned write can be cancelled without leaving data', async t => {
  const {base, io} = await setup(t);
  const open = fs.open;
  const openMock = t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    if (String(args[0]).endsWith('.partial')) {
      const write = handle.write.bind(handle);
      let writes = 0;
      t.mock.method(handle, 'write', async (data, offset, length, position) => {
        if (writes++) throw fault('ENOSPC');
        return write(data, offset, Math.min(length, 2), position);
      });
    }
    return handle;
  });
  const out = await io.createOutput();
  await assert.rejects(io.write({...out, offset:0, data:Buffer.from('incomplete')}), {code:'ENOSPC'});
  await io.cancel(out);
  openMock.mock.restore();
  const retry = await ready(io);
  await io.cancel(retry);
  await io.close();
  assert.deepEqual(await fs.readdir(base), []);
});
