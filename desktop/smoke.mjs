import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {_electron} from '../editor/node_modules/playwright/index.mjs';
const require=createRequire(import.meta.url), root=fileURLToPath(new URL('.',import.meta.url));
const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
env.CLEARWATER_SMOKE_PROFILE=randomUUID();
const electron=await _electron.launch({executablePath:require('electron'),args:[resolve(root)],env,timeout:30000});
console.log('Electron connected.');
const watchdog=setTimeout(()=>{console.error('Compatibility smoke exceeded 90 seconds.');electron.process().kill();},90000);
const errors=[],started=Date.now();
try {
  const page=await electron.firstWindow();
  page.setDefaultTimeout(30000);
  console.log('Editor window connected.');
  page.on('pageerror',error=>errors.push(error.message));
  await page.waitForURL('clearwater://app/');
  console.log('Bundled editor loaded.');
  await page.getByLabel('Choose photos',{exact:true}).waitFor({state:'attached'});
  console.log('Photo input ready.');
  const capabilities=await page.evaluate(async()=>{
    const canvas=new OffscreenCanvas(96,72),ctx=canvas.getContext('2d');
    ctx.fillStyle='#167387';ctx.fillRect(0,0,96,72);ctx.fillStyle='#e49843';ctx.fillRect(24,18,48,36);
    const png=Array.from(new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer()));
    const script=`postMessage({offscreen:typeof OffscreenCanvas,decoder:typeof VideoDecoder,encoder:typeof VideoEncoder})`;
    const url=URL.createObjectURL(new Blob([script],{type:'text/javascript'})),worker=new Worker(url);
    const workers=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Worker capability probe timed out.')),10000);worker.onmessage=e=>{clearTimeout(timer);resolve(e.data);};worker.onerror=e=>{clearTimeout(timer);reject(Error(e.message));};});
    worker.terminate();URL.revokeObjectURL(url);
    return {png,workers,secure:isSecureContext,node:typeof process,require:typeof require};
  });
  assert.equal(capabilities.secure,true);assert.equal(capabilities.node,'undefined');assert.equal(capabilities.require,'undefined');
  assert.equal(capabilities.workers.offscreen,'function');assert.equal(capabilities.workers.decoder,'function');assert.equal(capabilities.workers.encoder,'function');
  console.log('Secure worker APIs ready.');
  await page.getByLabel('Choose photos',{exact:true}).setInputFiles({name:'desktop-synthetic.png',mimeType:'image/png',buffer:Buffer.from(capabilities.png)});
  console.log('Synthetic photo submitted.');
  await page.waitForFunction(()=>document.querySelector('.top-actions .primary')?.disabled===false,null,{timeout:180000});
  const readyMs=Date.now()-started;
  // Default bundled AI model must have loaded and rendered in the unchanged worker.
  assert.ok(await page.locator('canvas[aria-label="Edited photo"]').count());
  const downloadPromise=page.waitForEvent('download',{timeout:180000});
  await page.getByRole('button',{name:'Download instead',exact:true}).click();
  const download=await downloadPromise;
  const dir=resolve(root,'test-results');await mkdir(dir,{recursive:true});
  await download.saveAs(resolve(dir,'desktop-synthetic-restore.jpg'));
  await page.screenshot({path:resolve(dir,'editor.png')});
  const preferences=await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences());
  assert.equal(preferences.sandbox,true);assert.equal(preferences.contextIsolation,true);assert.equal(preferences.nodeIntegration,false);
  assert.equal(await page.evaluate(async()=>{try{await fetch('https://example.com');return false;}catch{return true;}}),true);
  assert.deepEqual(errors,[]);
  delete capabilities.png;
  const report={platform:process.platform,readyMs,capabilities,versions:await electron.evaluate(()=>process.versions),metrics:await electron.evaluate(({app})=>app.getAppMetrics()),errors,note:'Point-in-time process metrics; not a peak-memory or large-file acceptance result.'};
  await writeFile(resolve(dir,'compatibility.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({pass:true,readyMs,capabilities},null,2));
} catch(error) {console.error(error);throw error;}
finally {clearTimeout(watchdog);await electron.close();}
