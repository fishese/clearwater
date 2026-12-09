import assert from 'node:assert/strict';
import {mkdir,writeFile,stat} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {_electron} from '../editor/node_modules/playwright/index.mjs';
const require=createRequire(import.meta.url), root=fileURLToPath(new URL('.',import.meta.url));
const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
env.CLEARWATER_SMOKE_PROFILE=randomUUID();
const reportDir=resolve(root,'test-results',`photo-${env.CLEARWATER_SMOKE_PROFILE}`);
const electron=await _electron.launch({executablePath:require('electron'),args:[resolve(root)],env,timeout:30000,acceptDownloads:true});
console.log('Electron connected.');
const watchdog=setTimeout(()=>{console.error('Compatibility smoke exceeded 90 seconds.');electron.process().kill();},90000);
const errors=[],started=Date.now();
try {
  const page=await electron.firstWindow();
  page.setDefaultTimeout(30000);
  console.log('Editor window connected.');
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.text().startsWith('CWTRACE')||message.type()==='error') console.log('Renderer:',message.text());});
  await page.waitForURL('clearwater://app/');
  console.log('Bundled editor loaded.');
  await page.getByLabel('Choose photos',{exact:true}).waitFor({state:'attached'});
  console.log('Photo input ready.');
  await page.evaluate(engine=>{
    const original=Worker.prototype.postMessage,watched=new WeakSet();
    Worker.prototype.postMessage=function(data,...rest){
      if(!watched.has(this)){watched.add(this);this.addEventListener('message',event=>console.log('CWTRACE receive',JSON.stringify({type:event.data?.type,operation:event.data?.operation,message:event.data?.message})));this.addEventListener('error',event=>console.log('CWTRACE worker-error',event.message));}
      if(engine&&data?.recipe)data={...data,recipe:{...data.recipe,engine,balancedAfterAI:undefined}};
      console.log('CWTRACE send',JSON.stringify({type:data?.type,engine:data?.recipe?.engine}));return original.call(this,data,...rest);
    };
  },process.env.CLEARWATER_SMOKE_ENGINE);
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
  try {await page.waitForFunction(()=>document.querySelector('.top-actions .primary')?.disabled===false,null,{timeout:30000});}
  catch(error) {
    const dir=reportDir;await mkdir(dir,{recursive:true});
    console.error('Photo readiness diagnostic:',await page.evaluate(()=>({toasts:Array.from(document.querySelectorAll('.toast,[role="status"],[role="alert"]')).map(e=>e.textContent),buttons:Array.from(document.querySelectorAll('.top-actions button')).map(e=>({text:e.textContent,disabled:e.disabled})),body:document.body.innerText.slice(0,7000)})));
    await page.screenshot({path:resolve(dir,'photo-failure.png'),timeout:5000}).catch(console.error);
    throw error;
  }
  const readyMs=Date.now()-started;
  console.log('Photo rendered.');
  // Default bundled AI model must have loaded and rendered in the unchanged worker.
  assert.ok(await page.locator('canvas[aria-label="Edited photo"]').count());
  const dir=reportDir;await mkdir(dir,{recursive:true});
  const outputPath=resolve(dir,'desktop-synthetic-restore.jpg');
  // The prototype uses its own Electron session partition, outside Playwright's
  // default-context download manager. Observe and save on that exact session.
  await electron.evaluate(({app,BrowserWindow},outputPath)=>{
    app.clearwaterPhotoDownload={state:'waiting'};
    BrowserWindow.getAllWindows()[0].webContents.session.once('will-download',(_event,item)=>{
      item.setSavePath(outputPath);
      app.clearwaterPhotoDownload={state:'started'};
      item.once('done',(_event,state)=>{app.clearwaterPhotoDownload={state};});
    });
  },outputPath);
  await page.getByRole('button',{name:'Download instead',exact:true}).click();
  const downloadStarted=Date.now();let downloadState;
  do {
    downloadState=await electron.evaluate(({app})=>app.clearwaterPhotoDownload.state);
    if(Date.now()-downloadStarted>20000)throw Error('Partition download timed out: '+downloadState);
    if(downloadState!=='completed')await new Promise(resolve=>setTimeout(resolve,100));
  }while(downloadState!=='completed');
  assert.ok((await stat(outputPath)).size>0);
  await page.screenshot({path:resolve(dir,'editor.png'),timeout:5000}).catch(error=>console.log('Optional screenshot:',error.message));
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
