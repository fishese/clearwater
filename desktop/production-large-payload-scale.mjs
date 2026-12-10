// Exercise the linked input, production worker, and native save with synthetic media.
import assert from 'node:assert/strict';
import {createReadStream} from 'node:fs';
import {mkdir, stat, writeFile} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {_electron} from '../editor/node_modules/playwright/index.mjs';

const require=createRequire(import.meta.url);
const root=fileURLToPath(new URL('.',import.meta.url));
const seconds=900;
assert.ok(Number.isSafeInteger(seconds)&&seconds>=1&&seconds<=900,'Use the scoped Windows linked ceiling.');
const prefix=process.env.CW_PAYLOAD_PREFIX??`production-payload-${seconds}-${randomUUID()}`;
assert.match(prefix,/^[a-zA-Z0-9-]+$/);
const env={...process.env,CW_VIDEO_SECONDS:String(seconds),CW_VIDEO_REPORT_PREFIX:prefix,CLEARWATER_SMOKE_PROFILE:randomUUID()};
delete env.ELECTRON_RUN_AS_NODE;
const fixture=resolve(root,`test-results/${prefix}-input.mp4`);
const output=resolve(root,`test-results/${prefix}-output.mp4`);
const reportPath=resolve(root,`test-results/${prefix}.json`);
const ffmpeg=execFileSync('python',['-c','import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'],{encoding:'utf8',windowsHide:true,timeout:20000}).trim();
await mkdir(resolve(root,'test-results'),{recursive:true});
console.log(JSON.stringify({stage:'generating fixture',prefix,fixture,output,reportPath}));
if(process.env.CW_PAYLOAD_REUSE!=='1')execFileSync(ffmpeg,['-hide_banner','-loglevel','error','-n','-f','lavfi','-i','testsrc2=size=640x360:rate=12,noise=alls=80:allf=t+u','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t',String(seconds),'-c:v','libx264','-preset','veryfast','-b:v','5500k','-minrate','5500k','-maxrate','5500k','-bufsize','11000k','-x264-params','nal-hrd=cbr','-pix_fmt','yuv420p','-c:a','aac','-metadata','creation_time=2024-03-04T05:06:07Z',fixture],{windowsHide:true,timeout:600000});
const inputSize=(await stat(fixture)).size;
assert.ok(inputSize>512*1024*1024&&inputSize<=1024*1024*1024,`Unexpected fixture bytes: ${inputSize}`);
const packets=execFileSync(ffmpeg,['-hide_banner','-loglevel','error','-i',fixture,'-map','0:v:0','-c:v','copy','-bsf:v','filter_units=remove_types=12','-f','framecrc','-'],{windowsHide:true,timeout:180000,encoding:'utf8',maxBuffer:8*1024*1024});
const encodedPicturePayloadBytes=packets.split('\n').filter(line=>line&&!line.startsWith('#')).reduce((sum,line)=>sum+Number(line.split(',')[4]),0);
assert.ok(encodedPicturePayloadBytes>512*1024*1024,'Non-filler encoded H.264 payload must exceed old cap.');
console.log(JSON.stringify({stage:'fixture ready',fixture,inputBytes:inputSize,encodedPicturePayloadBytes,prefix}));
if(process.env.CW_PAYLOAD_FIXTURE_ONLY==='1')process.exit(0);
async function sha256(file){
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(file))hash.update(chunk);
  return hash.digest('hex');
}

const sourceSha256=await sha256(fixture);
const app=await _electron.launch({executablePath:require('electron'),args:[resolve(root)],env,timeout:20000});
let stage='open application';
const watchdog=setTimeout(()=>{console.error(`Benchmark timed out during ${stage}.`);app.process().kill();},600000);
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
  stage='linked import'; console.log(JSON.stringify({stage}));
  const importStart=performance.now();
  await page.getByRole('button',{name:'Open video…',exact:true}).click();
  const exportButton=page.getByRole('button',{name:'Export video',exact:true});
  await page.waitForFunction(()=>document.querySelector('.top-actions .primary')?.disabled===false,null,{timeout:30000});
  const importElapsedMs=performance.now()-importStart; console.log(JSON.stringify({stage:'linked import complete',importElapsedMs}));
  assert.equal(await page.evaluate(()=>window.scaleSourceBytes),(await stat(fixture)).size);
  await page.locator('summary').filter({hasText:'Correction Engine'}).click();
  await page.getByLabel('Correction engine',{exact:true}).selectOption('balanced');
  await page.getByLabel('Video quality',{exact:true}).selectOption('source');
  const baselineWorkingSetKiB=(await app.evaluate(({app})=>app.getAppMetrics())).reduce((sum,item)=>sum+(item.memory?.workingSetSize??0),0);
  stage='production export and save'; console.log(JSON.stringify({stage}));
  const started=performance.now(); let nextProgress=10000;
  await exportButton.click();
  while(true){
    const metrics=await app.evaluate(({app})=>app.getAppMetrics());
    samples.push({elapsedMs:Math.round(performance.now()-started),workingSetKiB:metrics.reduce((sum,item)=>sum+(item.memory?.workingSetSize??0),0)});
    if(performance.now()-started>nextProgress){console.log(JSON.stringify({stage,elapsedMs:Math.round(performance.now()-started),workingSetKiB:samples.at(-1).workingSetKiB,progress:await page.locator('[aria-labelledby="export-title"]').textContent()}));nextProgress+=10000;}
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
  const report={fixture,output,seconds,width:640,height:360,framesPerSecond:12,settings,ffmpeg,sourceSha256,encodedPicturePayloadBytes,inputBytes:(await stat(fixture)).size,outputBytes:(await stat(output)).size,importElapsedMs,exportElapsedMs,baselineWorkingSetKiB,samples,maxSampledAggregateWorkingSetKiB:Math.max(...samples.map(s=>s.workingSetKiB)),versions:await app.evaluate(()=>process.versions),note:'Aggregate app working set sampled roughly every 250 ms during export/save. Sampling can miss peaks and shared pages can be counted more than once. Single real-payload synthetic 15-minute SDR result does not establish 4K, broad codecs, bounded memory or macOS capacity.'};
  await writeFile(reportPath,JSON.stringify(report,null,2),{flag:'wx'});
  console.log(JSON.stringify({reportPath,seconds,importElapsedMs,exportElapsedMs,inputBytes:report.inputBytes,outputBytes:report.outputBytes,maxSampledAggregateWorkingSetKiB:report.maxSampledAggregateWorkingSetKiB,samples:samples.length},null,2));
}finally{
  clearTimeout(watchdog);
  await app.close();
}

// Reuse independent FFmpeg decode checks for frame/sample timestamps and the creation date.
console.log(execFileSync('python',[resolve(root,'check-video-timing.py')],{env,encoding:'utf8',windowsHide:true,timeout:180000}).trim());
