import assert from 'node:assert/strict';
import {mkdir,writeFile,stat} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {_electron} from '../editor/node_modules/playwright/index.mjs';
const require=createRequire(import.meta.url),root=fileURLToPath(new URL('.',import.meta.url));
const seconds=Number(process.env.CW_VIDEO_SECONDS??2),prefix=process.env.CW_VIDEO_REPORT_PREFIX??'video';
assert.ok(Number.isInteger(seconds)&&seconds>=1&&seconds<=600);assert.match(prefix,/^[a-zA-Z0-9-]+$/);
const generated=await promisify(execFile)('python',[resolve(root,'create-video-fixture.py')],{windowsHide:true});
const fixture=resolve(root,`test-results/${prefix}-input.mp4`);
const before=createHash('sha256').update(await readFile(fixture)).digest('hex');
const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
env.CLEARWATER_SMOKE_PROFILE=randomUUID();
const app=await _electron.launch({executablePath:require('electron'),args:[resolve(root)],env});
try{
  const page=await app.firstWindow(),errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.waitForURL('clearwater://app/');
  await app.evaluate(({dialog},fixture)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[fixture]});},fixture);
  await page.goto('clearwater://app/desktop-feasibility.html');
  await page.waitForFunction(()=>!!window.feasibility);
  // Hold one acknowledged disk write to cancel while the real worker awaits I/O.
  // This host-only fixture controls scheduling; it does not mock the encoder or file bytes.
  let cancellation=null,partialRemoved=null;
  if(process.env.CW_VIDEO_SKIP_CANCEL!=='1'){
  await app.evaluate(({app})=>{
    const files=app.clearwaterFileIO,write=files.write.bind(files);let held=false;
    files.write=async args=>{const result=await write(args);if(!held){held=true;app.cancelTestToken=args.token;await new Promise(resolve=>{app.releaseTestWrite=resolve;});}return result;};
  });
  await page.evaluate(()=>window.feasibility.run());
  const cancelDeadline=Date.now()+120000;
  while(!await app.evaluate(({app})=>!!app.releaseTestWrite)){
    if(Date.now()>cancelDeadline)throw Error('Cancellation fixture never wrote output.');
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  await page.evaluate(()=>window.feasibility.cancel());
  // Give the worker cancellation message an event-loop turn before releasing disk acknowledgement.
  await new Promise(resolve=>setTimeout(resolve,100));
  await app.evaluate(({app})=>app.releaseTestWrite());
  await page.waitForFunction(()=>window.feasibility.status.type==='idle',null,{timeout:120000});
  cancellation=await page.evaluate(()=>window.feasibility.result);
  assert.equal(cancellation.type,'error');assert.equal(cancellation.cancelled,true);
  partialRemoved=await app.evaluate(async({app})=>{try{await app.clearwaterFileIO.read({token:app.cancelTestToken,offset:0,length:1});return false;}catch(error){return /closed/.test(String(error));}});
  assert.equal(partialRemoved,true);
  }
  const samples=[];
  await page.evaluate(()=>window.feasibility.run());
  const started=Date.now();
  while(!await page.evaluate(()=>!!window.feasibility.result)){
    samples.push({ms:Date.now()-started,metrics:await app.evaluate(({app})=>app.getAppMetrics())});
    if(Date.now()-started>300000)throw Error('Export smoke timed out.');
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  const result=await page.evaluate(()=>window.feasibility.result);assert.equal(result.type,'complete',JSON.stringify(result));
  await page.waitForFunction(()=>window.feasibility.status.type==='idle');
  assert.equal(result.frames,seconds*12);assert.ok(result.bytes>0);assert.ok(result.maxWrite<=1024*1024);
  assert.ok(result.metadataPatched>0);
  const after=createHash('sha256').update(await readFile(fixture)).digest('hex');assert.equal(before,after);
  // Resolve only the exact result from the app-owned prototype directory, using a host inspection.
  const output=await app.evaluate(({app},token)=>app.clearwaterFileIO?.resultPath(token)??null,result.result.token);
  const maxSampledAggregateWorkingSetKiB=Math.max(...samples.map(s=>s.metrics.reduce((sum,m)=>sum+m.memory.workingSetSize,0)));
  const report={fixture,seconds,generator:'python desktop/create-video-fixture.py',ffmpeg:generated.stdout.trim(),inputBytes:(await stat(fixture)).size,cancellation,partialRemoved,result,sourceHash:before,output,errors,samples,maxSampledAggregateWorkingSetKiB,note:'100ms sampled app process metrics, not guaranteed true peak. Cancellation, if enabled, holds first real disk write acknowledgement and retry uses the same worker. Low-resolution synthetic fixtures do not establish large-file or 4K capacity.'};
  assert.deepEqual(errors,[]);await mkdir(resolve(root,'test-results'),{recursive:true});await writeFile(resolve(root,`test-results/${prefix}.json`),JSON.stringify(report,null,2));
  console.log(JSON.stringify({pass:true,...result,output},null,2));
}finally{await app.close();}
