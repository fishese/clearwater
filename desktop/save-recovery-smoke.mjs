import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from '../editor/node_modules/playwright/index.mjs';

const require = createRequire(import.meta.url);
const root = resolve(fileURLToPath(new URL('.', import.meta.url)));
const id = randomUUID(), prefix = `save-recovery-${id}`;
const directory = resolve(root, 'test-results', prefix);
const fixture = resolve(root, 'test-results', `${prefix}-input.mp4`);
const output = resolve(directory, 'saved.mp4');
const env = {...process.env, CLEARWATER_SMOKE_PROFILE:id};
delete env.ELECTRON_RUN_AS_NODE;
await mkdir(directory, {recursive:true});
const ffmpeg = execFileSync('python', [resolve(root, 'create-video-fixture.py')], {
  env:{...process.env, CW_VIDEO_SECONDS:'2', CW_VIDEO_REPORT_PREFIX:prefix},
  encoding:'utf8', windowsHide:true, timeout:20000,
}).trim();
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const originalHash = hash(await readFile(fixture));
let electron;
const errors = [];
try {
  electron = await _electron.launch({executablePath:require('electron'), args:[root], env, timeout:20000});
  const page = await electron.firstWindow();
  page.setDefaultTimeout(25000);
  page.on('pageerror', error => errors.push(error.message));
  await page.waitForURL('clearwater://app/');
  await page.getByRole('button', {name:'Open video…', exact:true}).waitFor();
  await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    window.saveRecoveryExports = [];
    Worker.prototype.postMessage = function (data, ...args) {
      if (data?.type === 'export') window.saveRecoveryExports.push(data.desktopOutput?.token);
      return send.call(this, data, ...args);
    };
  });
  await electron.evaluate(({dialog, app}, {fixture, output}) => {
    dialog.showOpenDialog = async () => ({canceled:false, filePaths:[fixture]});
    app.saveRecoveryDialogs = 0;
    dialog.showSaveDialog = async () => {
      const attempt = ++app.saveRecoveryDialogs;
      if (attempt === 1) return {canceled:true};
      if (attempt === 2) return {canceled:false, filePath:fixture};
      if (attempt === 3) {
        const fs = process.getBuiltinModule('node:fs/promises');
        const copy = fs.copyFile;
        fs.copyFile = async (...args) => {
          fs.copyFile = copy;
          await fs.writeFile(args[1], 'synthetic partial output', {flag:'wx'});
          throw Object.assign(Error('Synthetic disk full'), {code:'ENOSPC'});
        };
      }
      return {canceled:false, filePath:output};
    };
  }, {fixture, output});
  await page.getByRole('button', {name:'Open video…', exact:true}).click();
  const exportButton = page.getByRole('button', {name:'Export video', exact:true});
  await page.waitForFunction(() => [...document.querySelectorAll('.top-actions button')].some(button => button.getAttribute('aria-label') === 'Export video' && !button.disabled));
  await page.getByLabel('Video quality', {exact:true}).selectOption('source');
  await exportButton.click();
  const dialog = page.getByRole('dialog', {name:'Exporting video'});
  const retry = dialog.getByRole('button', {name:'Save as…', exact:true});
  await retry.waitFor();
  assert.equal(await dialog.getByRole('button', {name:'Discard', exact:true}).isVisible(), true);
  const [token] = await page.evaluate(() => window.saveRecoveryExports);
  assert.equal(typeof token, 'string');
  await retry.click();
  await dialog.getByRole('alert').filter({hasText:'already exists'}).waitFor();
  assert.equal(hash(await readFile(fixture)), originalHash);
  await retry.click();
  await dialog.getByRole('alert').filter({hasText:'not enough disk space'}).waitFor();
  await retry.click();
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(await page.evaluate(() => window.saveRecoveryExports), [token]);
  assert.equal(await electron.evaluate(({app}) => app.saveRecoveryDialogs), 4);
  assert.equal(hash(await readFile(fixture)), originalHash);
  const saved = await readFile(output);
  assert.ok(saved.length > 1000);
  await assert.rejects(page.evaluate(token => window.desktopFiles.invoke('read', {token, offset:0, length:1}), token), /closed/);
  const decoded = spawnSync(ffmpeg, ['-v','error','-i',output,'-f','null','-'], {timeout:15000, windowsHide:true});
  assert.equal(decoded.status, 0, decoded.stderr?.toString());
  assert.deepEqual(errors, []);
  const report = {pass:true, id, output, dialogs:4, workerExports:1, tokenReused:true, cancelledDialogRetry:true,
    collisionRetry:true, diskFullRetry:true, savedOutputDecodes:true, sourceUnchanged:true, outputBytes:saved.length, pageErrors:errors};
  await writeFile(resolve(directory, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await electron?.close();
}
