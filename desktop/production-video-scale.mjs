// Exercise the linked input, production worker, and native save with synthetic media.
import assert from 'node:assert/strict';
import {createReadStream} from 'node:fs';
import {stat, writeFile} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {_electron} from '../editor/node_modules/playwright/index.mjs';

const require=createRequire(import.meta.url);
const root=fileURLToPath(new URL('.',import.meta.url));
const seconds=Number(process.env.CW_VIDEO_SECONDS??300);
assert.ok(Number.isSafeInteger(seconds)&&seconds>=1&&seconds<=600,'Use a synthetic duration within the production 600-second ceiling.');
const prefix=`production-scale-${seconds}-${randomUUID()}`;
const env={...process.env,CW_VIDEO_SECONDS:String(seconds),CW_VIDEO_REPORT_PREFIX:prefix,CLEARWATER_SMOKE_PROFILE:randomUUID()};
delete env.ELECTRON_RUN_AS_NODE;
const fixture=resolve(root,`test-results/${prefix}-input.mp4`);
const output=resolve(root,`test-results/${prefix}-output.mp4`);
const reportPath=resolve(root,`test-results/${prefix}.json`);
const ffmpeg=execFileSync('python',[resolve(root,'create-video-fixture.py')],{env,encoding:'utf8',windowsHide:true,timeout:35000}).trim();
async function sha256(file){
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(file))hash.update(chunk);
  return hash.digest('hex');
}

const sourceSha256=await sha256(fixture);
const app=await _electron.launch({executablePath:require('electron'),args:[resolve(root)],env,timeout:20000});
let stage='open application';
const watchdog=setTimeout(()=>{console.error(`Benchmark timed out during ${stage}.`);app.process().kill();},150000);
const samples=[],errors=[];
try{
  const page=await app.firstWindow();
  page.on('pageerror',error=>errors.push(error.message));
  await page.waitForURL('clearwater://app/');
  await app.evaluate(({dialog},{fixture,output})=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[fixture]});
    dialog.showSaveDialog=async()=>({canceled:false,filePath:output});
  },{fixture,output});
  await page.evaluate(()=>{
    const post=Worker.prototype.postMessage;
    Worker.prototype.postMessage=function(data,...args){
      if(data?.type==='load'&&data.desktopSource&&!data.blob)window.scaleSourceBytes=data.desktopSource.size;
      if(data?.type==='export'&&data.recipe)window.scaleExport={engine:data.recipe.engine,mode:data.exportMode,keepAudio:data.keepAudio,keepMetadata:data.keepMetadata,disk:!!data.desktopOutput};
      return post.call(this,data,...args);
    };
  });
  stage='linked import';
  const importStart=performance.now();
  await page.getByRole('button',{name:'Open video…',exact:true}).click();
  const exportButton=page.getByRole('button',{name:'Export video',exact:true});
  await page.waitForFunction(()=>document.querySelector('.top-actions .primary')?.disabled===false,null,{timeout:30000});
  const importElapsedMs=performance.now()-importStart;
  assert.equal(await page.evaluate(()=>window.scaleSourceBytes),(await stat(fixture)).size);
  await page.locator('summary').filter({hasText:'Correction Engine'}).click();
  await page.getByLabel('Correction engine',{exact:true}).selectOption('balanced');
  await page.getByLabel('Video quality',{exact:true}).selectOption('source');
  const baselineWorkingSetKiB=(await app.evaluate(({app})=>app.getAppMetrics())).reduce((sum,item)=>sum+(item.memory?.workingSetSize??0),0);
  stage='production export and save';
  const started=performance.now();
  await exportButton.click();
  while(true){
    const metrics=await app.evaluate(({app})=>app.getAppMetrics());
    samples.push({elapsedMs:Math.round(performance.now()-started),workingSetKiB:metrics.reduce((sum,item)=>sum+(item.memory?.workingSetSize??0),0)});
    try{await stat(output);break;}
    catch(error){if(error.code!=='ENOENT')throw error;}
    await wait(250);
  }
  const exportElapsedMs=performance.now()-started;
  await page.waitForFunction(()=>!document.querySelector('[aria-labelledby="export-title"]'),null,{timeout:15000});
  const settings=await page.evaluate(()=>window.scaleExport);
  assert.deepEqual(settings,{engine:'balanced',mode:'source',keepAudio:true,keepMetadata:true,disk:true});
  assert.equal(await sha256(fixture),sourceSha256);
  assert.deepEqual(errors,[]);
  const report={fixture,output,seconds,width:320,height:240,framesPerSecond:12,settings,ffmpeg,sourceSha256,inputBytes:(await stat(fixture)).size,outputBytes:(await stat(output)).size,importElapsedMs,exportElapsedMs,baselineWorkingSetKiB,samples,maxSampledAggregateWorkingSetKiB:Math.max(...samples.map(s=>s.workingSetKiB)),versions:await app.evaluate(()=>process.versions),note:'Aggregate app working set sampled roughly every 250 ms during export/save. Sampling can miss peaks and shared pages can be counted more than once. Low-resolution synthetic SDR results do not establish 4K or large-file capacity.'};
  await writeFile(reportPath,JSON.stringify(report,null,2),{flag:'wx'});
  console.log(JSON.stringify({reportPath,seconds,importElapsedMs,exportElapsedMs,inputBytes:report.inputBytes,outputBytes:report.outputBytes,maxSampledAggregateWorkingSetKiB:report.maxSampledAggregateWorkingSetKiB,samples:samples.length},null,2));
}finally{
  clearTimeout(watchdog);
  await app.close();
}

// Reuse independent FFmpeg decode checks for frame/sample timestamps and the creation date.
console.log(execFileSync('python',[resolve(root,'check-video-timing.py')],{env,encoding:'utf8',windowsHide:true,timeout:35000}).trim());
