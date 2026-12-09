// Real production worker vs file-backed adapter; synthetic video only, same runtime.
import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile, stat} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {execFileSync, spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from '../editor/node_modules/playwright/index.mjs';
const require=createRequire(import.meta.url),root=fileURLToPath(new URL('.',import.meta.url));
const runId=randomUUID();
const prefix=`parity-${runId}`;
const fixtureEnv={...process.env,CW_VIDEO_SECONDS:'2',CW_VIDEO_REPORT_PREFIX:prefix};
const ffmpeg=execFileSync('python',[resolve(root,'create-video-fixture.py')],{env:fixtureEnv,encoding:'utf8',windowsHide:true,timeout:20000}).trim();
const fixture=resolve(root,`test-results/${prefix}-input.mp4`),dir=resolve(root,`test-results/${prefix}`);
await mkdir(dir,{recursive:true});
const hash=async file=>createHash('sha256').update(await readFile(file)).digest('hex'),originalHash=await hash(fixture);
const env={...process.env,CLEARWATER_SMOKE_PROFILE:randomUUID()};delete env.ELECTRON_RUN_AS_NODE;
const app=await _electron.launch({executablePath:require('electron'),args:[resolve(root)],env,timeout:20000});
let stage='window';
const watchdog=setTimeout(()=>{console.error('Parity watchdog at stage:',stage);app.process().kill();},90000);
try {
  const page=await app.firstWindow(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(15000);page.setDefaultNavigationTimeout(15000);
  await page.waitForURL('clearwater://app/');await page.getByLabel('Choose photos',{exact:true}).waitFor({state:'attached'});
  await page.evaluate(()=>{
    const post=Worker.prototype.postMessage;
    Worker.prototype.postMessage=function(data,...args){if(data?.type==='export'&&data.recipe)window.parityProductionExport=data;return post.call(this,data,...args);};
  });
  stage='production import';console.log(stage);
  await page.getByLabel('Choose photos',{exact:true}).setInputFiles(fixture);
  const ready=()=>page.waitForFunction(()=>document.querySelector('.top-actions .primary')?.disabled===false,null,{timeout:20000});
  await ready();
  await page.locator('summary').filter({hasText:'Correction Engine'}).click();
  await page.getByLabel('Correction engine',{exact:true}).selectOption('balanced');await ready();
  await page.getByLabel('Video quality',{exact:true}).selectOption('source');
  const production=resolve(dir,'production.mp4');
  await app.evaluate(({dialog},output)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:output});},production);
  stage='production export';console.log(stage);
  const started=Date.now(),samples=[];
  await page.getByRole('button',{name:'Export video',exact:true}).click();
  const deadline=Date.now()+20000;
  while(true){
    samples.push((await app.evaluate(({app})=>app.getAppMetrics())).reduce((total,p)=>total+(p.memory?.workingSetSize??0),0));
    try {await stat(production);break;} catch(error){if(error.code!=='ENOENT')throw error;}
    assert.ok(Date.now()<deadline,'Production native export timed out');await new Promise(r=>setTimeout(r,100));
  }
  await page.waitForFunction(()=>!document.querySelector('[aria-labelledby="export-title"]'),null,{timeout:20000});
  const exportElapsedMs=Date.now()-started;
  const settings=await page.evaluate(()=>window.parityProductionExport);
  assert.equal(settings.recipe.engine,'balanced');assert.equal(settings.exportMode,'source');
  await app.evaluate(({dialog},fixture)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[fixture]});},fixture);
  stage='harness export';console.log(stage);
  await page.goto('clearwater://app/desktop-feasibility.html');await page.waitForFunction(()=>!!window.feasibility);
  await page.evaluate(()=>window.feasibility.run());await page.waitForFunction(()=>!!window.feasibility.result,null,{timeout:20000});
  const result=await page.evaluate(()=>window.feasibility.result);assert.equal(result.type,'complete',JSON.stringify(result));
  await page.waitForFunction(()=>window.feasibility.status.type==='idle');
  const harness=await app.evaluate(({app},token)=>app.clearwaterFileIO.resultPath(token),result.result.token);
  stage='independent decode';console.log(stage);
  function decode(file,audio=false){
    const args=['-hide_banner','-i',file,...(audio?['-map','0:a:0','-f','s16le','-acodec','pcm_s16le']:['-map','0:v:0','-vf','showinfo','-pix_fmt','rgb24','-fps_mode','passthrough','-f','rawvideo']),'-'];
    const decoded=spawnSync(ffmpeg,args,{maxBuffer:64*1024*1024,timeout:15000,windowsHide:true});assert.equal(decoded.status,0,decoded.stderr?.toString());
    return {data:decoded.stdout,times:[...decoded.stderr.toString().matchAll(/\bn:\s*\d+\s+pts:\s*[-\d]+\s+pts_time:([-\d.e+]+)/g)].map(m=>Number(m[1]))};
  }
  const pv=decode(production),hv=decode(harness),pa=decode(production,true),ha=decode(harness,true);
  assert.equal(pv.data.length,hv.data.length);assert.equal(pv.data.length,24*320*240*3);assert.equal(pv.times.length,24);assert.deepEqual(pv.times,hv.times);
  let sum=0,max=0;for(let i=0;i<pv.data.length;i++){const d=Math.abs(pv.data[i]-hv.data[i]);sum+=d;max=Math.max(max,d);}
  const audioIdentical=pa.data.equals(ha.data);
  const report={fixture,originalHash,production,harness,recipe:settings.recipe,settings:{exportMode:settings.exportMode,keepAudio:settings.keepAudio,keepMetadata:settings.keepMetadata},video:{width:320,height:240,frames:pv.times.length,rgbBytes:pv.data.length,maxAbsoluteDifference:max,meanAbsoluteDifference:sum/pv.data.length,timestamps:pv.times},audio:{productionDecodedBytes:pa.data.length,harnessDecodedBytes:ha.data.length,identical:audioIdentical},exportElapsedMs,sampledWorkingSetKiB:{max:Math.max(...samples),count:samples.length},versions:await app.evaluate(()=>process.versions),note:'Two-second synthetic parity only; sampled process working set is not a true peak, and this is not perceptual quality, capacity, HDR, AI sampling or hardware acceptance.'};
  await writeFile(resolve(dir,'report.json'),JSON.stringify(report,null,2));
  assert.equal(max,0,'Decoded RGB pixels differ');assert.equal(audioIdentical,true,'Decoded audio differs');assert.equal(await hash(fixture),originalHash);assert.deepEqual(errors,[]);
  console.log(JSON.stringify({pass:true,video:report.video,audio:report.audio,exportElapsedMs,sampledWorkingSetKiB:report.sampledWorkingSetKiB},null,2));
} catch(error){console.error('Parity failed at stage:',stage);throw error;}
finally {clearTimeout(watchdog);await app.close();}
