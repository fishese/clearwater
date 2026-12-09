import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, stat, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {_electron} from '../editor/node_modules/playwright/index.mjs';

const require = createRequire(import.meta.url);
const desktopRoot = resolve(fileURLToPath(new URL('./', import.meta.url)));
const prefix = `production-cancel-${randomUUID()}`;
const evidenceDir = resolve(desktopRoot, 'test-results', prefix);
const source = resolve(desktopRoot, 'test-results', `${prefix}-input.mp4`);
const output = resolve(evidenceDir, 'retry.mp4');
await mkdir(evidenceDir, {recursive:true});
const ffmpeg = execFileSync('python', [resolve(desktopRoot, 'create-video-fixture.py')], {
  env:{...process.env,CW_VIDEO_SECONDS:'2',CW_VIDEO_REPORT_PREFIX:prefix},
  encoding:'utf8',windowsHide:true,timeout:20000,
}).trim();
const hash = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const originalHash = await hash(source);
const env = {...process.env,CLEARWATER_SMOKE_PROFILE:randomUUID()};
delete env.ELECTRON_RUN_AS_NODE;
const electron = await _electron.launch({executablePath:require('electron'),args:[desktopRoot],env,timeout:20000});

async function poll(action, description) {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const observed = await action();
    if (observed) return observed;
    await wait(50);
  }
  throw Error(`Timed out waiting for ${description}`);
}

const errors = [];
let stage = 'startup';
const watchdog = setTimeout(() => { console.error(`Watchdog during ${stage}`); electron.process().kill(); }, 90000);
try {
  const page = await electron.firstWindow();
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  await page.waitForURL('clearwater://app/');
  await page.getByLabel('Choose photos',{exact:true}).waitFor({state:'attached'});
  await page.evaluate(() => {
    const original = Worker.prototype.postMessage;
    const identities = new WeakMap();
    let nextWorker = 0;
    window.cancelProbe = [];
    Worker.prototype.postMessage = function(data, ...args) {
      if (!identities.has(this)) identities.set(this, ++nextWorker);
      if (['load','cancel','export'].includes(data?.type)) {
        window.cancelProbe.push({type:data.type, id:identities.get(this), gen:data.gen,
          request:data.request, nativeSource:!!data.desktopSource, nativeOutput:!!data.desktopOutput});
      }
      return original.call(this, data, ...args);
    };
  });
  await electron.evaluate(({app,dialog},{source,output}) => {
    const fs = process.getBuiltinModule('node:fs/promises');
    const path = process.getBuiltinModule('node:path');
    const actualOpen = fs.open;
    const actualUnlink = fs.unlink;
    const probe = {paths:[],removed:[],saveCalls:0};
    app.clearwaterCancellationProbe = probe;
    dialog.showOpenDialog = async () => ({canceled:false,filePaths:[source]});
    dialog.showSaveDialog = async () => {probe.saveCalls++;return {canceled:false,filePath:output};};
    fs.open = async (file, flags, ...args) => {
      const handle = await actualOpen(file, flags, ...args);
      if (flags !== 'wx+' || typeof file !== 'string' || !file.endsWith('.partial') ||
        !path.basename(path.dirname(file)).startsWith('clearwater-desktop-')) return handle;
      probe.paths.push(file);
      if (probe.paths.length !== 1) return handle;
      const actualWrite = handle.write.bind(handle);
      handle.write = async (...writeArgs) => {
        const result = await actualWrite(...writeArgs);
        if (!probe.heldOnce) {
          probe.heldOnce = true;
          probe.heldBytes = result.bytesWritten;
          await new Promise(resolve => {probe.release = resolve;});
          delete probe.release;
        }
        return result;
      };
      return handle;
    };
    fs.unlink = async (file, ...args) => {
      const result = await actualUnlink(file, ...args);
      if (probe.paths.includes(file)) probe.removed.push(file);
      return result;
    };
  },{source,output});

  stage = 'import';
  const nativePicker = page.getByRole('button',{name:/^open video(?:…|\.\.\.)?$/i}).first();
  if (await nativePicker.isVisible()) await nativePicker.click();
  else await page.getByLabel('Choose photos',{exact:true}).setInputFiles(source);
  const exportButton = page.getByRole('button',{name:'Export video',exact:true});
  await exportButton.waitFor();
  const ready = () => page.waitForFunction(() => document.querySelector('.top-actions .primary')?.disabled === false);
  await ready();
  const engine = page.getByLabel('Correction engine',{exact:true});
  if (!await engine.isVisible()) await page.locator('summary').filter({hasText:'Correction Engine'}).click();
  await engine.selectOption('balanced');
  await ready();
  await page.getByLabel('Video quality',{exact:true}).selectOption('source');

  stage = 'held first write';
  await exportButton.click();
  const heldBytes = await poll(() => electron.evaluate(({app}) => {
    const probe = app.clearwaterCancellationProbe;
    return probe.release && probe.heldBytes;
  }), 'the first real disk write');
  assert.ok(heldBytes > 0);
  await page.getByRole('button',{name:'Cancel export',exact:true}).click();
  await page.getByRole('status').filter({hasText:'Export cancelled.'}).waitFor();
  assert.equal(await electron.evaluate(({app})=>app.clearwaterCancellationProbe.saveCalls),0);

  stage = 'retry while cancellation cleanup is queued';
  await exportButton.click();
  await electron.evaluate(({app})=>app.clearwaterCancellationProbe.release());
  await poll(async () => {
    try { return (await stat(output)).size; }
    catch(error) { if (error.code !== 'ENOENT') throw error; }
  }, 'the saved retry');
  await page.waitForFunction(() => !document.querySelector('[aria-labelledby="export-title"]'));
  const evidence = await electron.evaluate(async ({app}) => {
    const fs = process.getBuiltinModule('node:fs/promises');
    const probe = app.clearwaterCancellationProbe;
    let firstPartialExists = true;
    try { await fs.stat(probe.paths[0]); }
    catch(error) { if (error.code !== 'ENOENT') throw error; firstPartialExists = false; }
    return {created:probe.paths.length, firstPartialRemoved:probe.removed.includes(probe.paths[0]) && !firstPartialExists,
      saveCalls:probe.saveCalls};
  });
  const workerEvents = await page.evaluate(() => window.cancelProbe);
  const exports = workerEvents.filter(event => event.type === 'export');
  const cancels = workerEvents.filter(event => event.type === 'cancel');
  assert.equal(exports.length,2);
  assert.equal(cancels.length,1);
  assert.equal(exports[0].id,exports[1].id);
  assert.equal(cancels[0].id,exports[0].id);
  assert.ok(exports.every(event=>event.nativeOutput));
  assert.equal(evidence.created,2);
  assert.equal(evidence.firstPartialRemoved,true);
  assert.equal(evidence.saveCalls,1);

  stage = 'independent decode and original verification';
  execFileSync(ffmpeg,['-hide_banner','-i',output,'-map','0:v:0','-map','0:a:0','-f','null','-'],{
    encoding:'utf8',stdio:['ignore','ignore','pipe'],windowsHide:true,timeout:15000,
  });
  const sourceHashAfter = await hash(source);
  assert.equal(sourceHashAfter,originalHash);
  assert.deepEqual(errors,[]);
  const report = {source,output,sourceHashBefore:originalHash,sourceHashAfter,outputBytes:(await stat(output)).size,
    fixture:{width:320,height:240,seconds:2,frameRate:12},heldBytes,evidence,workerEvents,
    independentlyDecoded:true,nativeSource:workerEvents.some(event=>event.type==='load'&&event.nativeSource),pageErrors:errors};
  await writeFile(resolve(evidenceDir,'report.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({pass:true,evidenceDir,...report},null,2));
} catch(error) {
  console.error(`Failed during ${stage}`);
  throw error;
} finally {
  clearTimeout(watchdog);
  await electron.evaluate(({app})=>app.clearwaterCancellationProbe?.release?.()).catch(()=>{});
  await electron.close();
}
