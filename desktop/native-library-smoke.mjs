import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {appendFile,mkdir,readFile,rename,stat,utimes,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {_electron} from '../editor/node_modules/playwright/index.mjs';

const require=createRequire(import.meta.url);
const root=resolve(fileURLToPath(new URL('.',import.meta.url)));
const id=randomUUID(), prefix=`native-library-${id}`;
const dir=resolve(root,'test-results',prefix);
const fixture=resolve(root,'test-results',`${prefix}-input.mp4`);
const moved=resolve(dir,'relocated.mov'),wrong=resolve(dir,'wrong.mp4');
const changed=resolve(dir,'changed-during-load.mp4');
const futureSource=resolve(dir,'future-version.mp4'),downloadedRecipe=resolve(dir,'recovered-recipe.json');
const before=resolve(dir,'native-original.mp4'),after=resolve(dir,'native-relinked.mp4'),legacy=resolve(dir,'legacy-file.mp4');
const env={...process.env,CLEARWATER_SMOKE_PROFILE:id};
delete env.ELECTRON_RUN_AS_NODE;
await mkdir(dir,{recursive:true});
const ffmpeg=execFileSync('python',[resolve(root,'create-video-fixture.py')],{
  env:{...process.env,CW_VIDEO_SECONDS:'2',CW_VIDEO_REPORT_PREFIX:prefix},encoding:'utf8',windowsHide:true,timeout:20000,
}).trim();
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const sourceBytes=await readFile(fixture),sourceHash=digest(sourceBytes);
const wrongBytes=Buffer.from(sourceBytes);
wrongBytes[wrongBytes.length-1]^=1;
await writeFile(wrong,wrongBytes,{flag:'wx'});
const times=await stat(fixture);
await utimes(wrong,times.atime,times.mtime);

let electron,page,stage='startup';
const errors=[];
const watchdog=setTimeout(()=>{console.error(`Watchdog during ${stage}`);electron?.process().kill();},90000);

async function start(){
  electron=await _electron.launch({executablePath:require('electron'),args:[root],env,timeout:15000});
  page=await electron.firstWindow();
  page.setDefaultTimeout(13000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.waitForURL('clearwater://app/');
  await page.getByRole('button',{name:'Open video…',exact:true}).waitFor();
}

async function waitFor(check,label){
  const deadline=Date.now()+13000;
  while(Date.now()<deadline){
    const result=await check();
    if(result)return result;
    await delay(50);
  }
  throw Error(`Timed out waiting for ${label}.`);
}

const ready=()=>page.waitForFunction(()=>[...document.querySelectorAll('.top-actions button')].some(button=>button.getAttribute('aria-label')==='Export video'&&!button.disabled));
const rows=()=>page.evaluate(()=>window.desktopFiles.invoke('listVideos'));
const choose=filename=>electron.evaluate(({dialog},source)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[source]});},filename);
const indexedRows=()=>page.evaluate(async()=>{
  const db=await new Promise((resolve,reject)=>{
    const request=indexedDB.open('clearwater-library',3);
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
  try {
    const stores=['photos','photo-metadata','camera-originals'];
    const transaction=db.transaction(stores,'readonly');
    const read=store=>new Promise((resolve,reject)=>{
      const request=transaction.objectStore(store).getAll();
      request.onsuccess=()=>resolve(request.result.map(row=>({id:row.id,name:row.file?.name,size:row.file?.size})));
      request.onerror=()=>reject(request.error);
    });
    return Object.fromEntries(await Promise.all(stores.map(async store=>[store,await read(store)])));
  } finally { db.close(); }
});

async function exportTo(filename){
  await electron.evaluate(({dialog},destination)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:destination});},filename);
  await page.getByLabel('Video quality',{exact:true}).selectOption('source');
  await ready();
  await page.getByRole('button',{name:'Export video',exact:true}).click();
  await waitFor(async()=>{
    try{return (await stat(filename)).size;}
    catch(error){if(error.code!=='ENOENT')throw error;}
  },`saved ${filename}`);
  await page.waitForFunction(()=>!document.querySelector('[aria-labelledby="export-title"]'));
}

function decode(file,audio=false){
  const args=['-hide_banner','-i',file,...(audio?
    ['-map','0:a:0','-af','ashowinfo','-f','s16le','-acodec','pcm_s16le']:
    ['-map','0:v:0','-vf','showinfo','-pix_fmt','rgb24','-fps_mode','passthrough','-f','rawvideo']),'-'];
  const result=spawnSync(ffmpeg,args,{maxBuffer:64*1024*1024,timeout:13000,windowsHide:true});
  assert.equal(result.status,0,result.stderr?.toString());
  const diagnostics=result.stderr.toString();
  const timestamps=[...diagnostics.matchAll(/\bn:\s*\d+\s+pts:\s*[-\d]+\s+pts_time:\s*([-\d.e+]+)/g)].map(match=>Number(match[1]));
  return {hash:digest(result.stdout),bytes:result.stdout.length,timestamps,
    date:diagnostics.match(/creation_time\s*:\s*(\S+)/)?.[1]};
}

try{
  await start();
  await page.evaluate(()=>{
    const send=Worker.prototype.postMessage;
    window.nativeLibraryLoads=[];
    Worker.prototype.postMessage=function(data,...args){
      if(data?.type==='load')window.nativeLibraryLoads.push({nativeSource:!!data.desktopSource,hasBlob:!!data.blob});
      return send.call(this,data,...args);
    };
  });
  stage='native pick';
  await choose(fixture);
  await page.getByRole('button',{name:'Open video…',exact:true}).click();
  await ready();
  assert.deepEqual(await page.evaluate(()=>window.nativeLibraryLoads.at(-1)),{nativeSource:true,hasBlob:false});
  const initial=await waitFor(async()=>{
    const [row]=await rows();return row?.recipe&&row;
  },'the initial saved native record');
  assert.equal(initial.file,undefined);assert.equal(initial.hash,undefined);assert.equal(initial.token,undefined);
  assert.equal(initial.size,sourceBytes.length);
  const recipe={...initial.recipe,engine:'balanced',strength:.73,manual:{...initial.recipe.manual,warmth:28}};
  const upload={name:'synthetic-test-recipe.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(recipe))};
  stage='save custom edit';
  await page.getByLabel('Choose recipe',{exact:true}).setInputFiles(upload);
  const edited=await waitFor(async()=>{
    const [row]=await rows();return row?.recipe?.strength===recipe.strength&&row;
  },'the native recipe change');
  assert.deepEqual(await indexedRows(),{photos:[],'photo-metadata':[],'camera-originals':[]});
  await exportTo(before);
  assert.equal(digest(await readFile(fixture)),sourceHash);
  await electron.close();electron=undefined;

  stage='restart same profile';
  await start();
  await ready();
  const [restored]=await rows();
  assert.equal(restored.id,initial.id);assert.equal(restored.status,'ready');assert.deepEqual(restored.recipe,edited.recipe);
  assert.deepEqual(await indexedRows(),{photos:[],'photo-metadata':[],'camera-originals':[]});
  await electron.close();electron=undefined;

  stage='source move and relink';
  await rename(fixture,moved);
  await start();
  await page.getByRole('heading',{name:'Original video is missing',exact:true}).waitFor();
  const [missing]=await rows();
  assert.equal(missing.id,initial.id);assert.equal(missing.status,'missing');assert.deepEqual(missing.recipe,edited.recipe);
  const relink=page.getByRole('button',{name:'Relink video…',exact:true});
  await choose(wrong);
  await relink.click();
  await page.getByText(/Could not relink the video/).waitFor();
  assert.equal((await rows())[0].status,'missing');
  await choose(moved);
  await relink.click();
  await ready();
  const [relinked]=await rows();
  assert.equal(relinked.id,initial.id);assert.equal(relinked.name,'relocated.mov');assert.equal(relinked.status,'ready');
  assert.deepEqual(relinked.recipe,edited.recipe);
  if(edited.thumbnail)assert.ok(relinked.thumbnail?.startsWith('data:image/jpeg;base64,'));
  assert.deepEqual(await indexedRows(),{photos:[],'photo-metadata':[],'camera-originals':[]});
  await exportTo(after);
  assert.equal(digest(await readFile(moved)),sourceHash);

  stage='source mutation during a native worker read';
  await page.getByTitle('Remove video reference',{exact:true}).click();
  await waitFor(async()=>(await rows()).length===0,'removal of the native reference');
  assert.equal(digest(await readFile(moved)),sourceHash);
  await writeFile(changed,sourceBytes,{flag:'wx'});
  await choose(changed);
  await electron.evaluate(({app},filename)=>{
    const fs=process.getBuiltinModule('node:fs/promises');
    const expected=filename.toLowerCase();
    const open=fs.open;
    let sourceOpens=0;
    fs.open=async (file,...options)=>{
      const handle=await open(file,...options);
      // The first open fingerprints the selection. The second opens the worker's live source.
      if(typeof file!=='string'||file.toLowerCase()!==expected||++sourceOpens!==2)return handle;
      const stat=handle.stat.bind(handle);
      let sourceStats=0;
      handle.stat=async (...args)=>{
        // The first stat verifies the open. Hold the next stat before the first ranged read.
        if(++sourceStats===2)await new Promise(resolve=>{app.releaseSourceRead=resolve;});
        return stat(...args);
      };
      return handle;
    };
  },changed);
  await page.getByRole('button',{name:'Open video…',exact:true}).click();
  await waitFor(()=>electron.evaluate(({app})=>!!app.releaseSourceRead),'an in-flight positioned source read');
  await appendFile(changed,Buffer.of(1));
  await electron.evaluate(({app})=>{app.releaseSourceRead();delete app.releaseSourceRead;});
  await page.getByRole('heading',{name:'Original video changed',exact:true}).waitFor();
  const [changedRecord]=await rows();
  assert.equal(changedRecord.status,'changed');
  await choose(moved);
  await relink.click();
  await ready();
  const [recovered]=await rows();
  assert.equal(recovered.id,changedRecord.id);assert.equal(recovered.status,'ready');
  await page.getByTitle('Remove video reference',{exact:true}).click();
  await waitFor(async()=>(await rows()).length===0,'removal after the live relink');
  assert.equal(digest(await readFile(changed)),digest(Buffer.concat([sourceBytes,Buffer.of(1)])));

  stage='legacy browser-file parity control';
  await page.getByLabel('Choose photos',{exact:true}).setInputFiles(moved);
  await ready();
  await page.getByLabel('Choose recipe',{exact:true}).setInputFiles({...upload,buffer:Buffer.from(JSON.stringify(edited.recipe))});
  await page.getByText('Recipe applied.',{exact:true}).waitFor();
  await ready();
  await exportTo(legacy);
  assert.equal(digest(await readFile(moved)),sourceHash);
  assert.equal(digest(await readFile(wrong)),digest(wrongBytes));

  stage='independent A/V decode';
  const decoded=[before,after,legacy].map(file=>({video:decode(file),audio:decode(file,true)}));
  assert.deepEqual(decoded[0],decoded[1]);
  assert.deepEqual(decoded[0],decoded[2]);
  assert.equal(decoded[0].video.timestamps.length,24);
  assert.ok(decoded[0].audio.timestamps.length>0);
  assert.equal(decoded[0].video.date,'2024-03-04T05:06:07.000000Z');

  stage='unsupported recipe after restart';
  await writeFile(futureSource,sourceBytes,{flag:'wx'});
  await choose(futureSource);
  await page.getByRole('button',{name:'Open video…',exact:true}).click();
  await ready();
  const saved=await waitFor(async()=>{
    const [row]=await rows();return row?.name==='future-version.mp4'&&row.recipe&&row;
  },'the saved recipe for the version-compatibility fixture');
  const manifestPath=await electron.evaluate(({app})=>{
    const path=process.getBuiltinModule('node:path');
    return path.join(app.getPath('userData'),'video-library.json');
  });
  assert.equal(manifestPath,resolve(root,'profile',id,'video-library.json'));
  await electron.close();electron=undefined;
  const manifest=JSON.parse(await readFile(manifestPath,'utf8'));
  assert.equal(manifest.entries.length,1);
  assert.equal(manifest.entries[0].id,saved.id);
  const futureRecipe={...saved.recipe,version:2,futureSettings:{strength:.41,model:'future-model'}};
  manifest.entries[0].recipe=futureRecipe;
  const unsupportedManifest=JSON.stringify(manifest);
  await writeFile(manifestPath,unsupportedManifest);

  await start();
  const unsupportedTile=page.locator('.photo-select[title="future-version.mp4"]');
  await unsupportedTile.click();
  await page.getByRole('heading',{name:'Saved video recipe could not be opened',exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'Export video',exact:true}).isDisabled(),true);
  await page.getByLabel('Choose recipe',{exact:true}).setInputFiles(upload);
  await electron.evaluate(({app,BrowserWindow},destination)=>{
    app.nativeLibraryRecipeDownload='waiting';
    BrowserWindow.getAllWindows()[0].webContents.session.once('will-download',(_event,item)=>{
      item.setSavePath(destination);
      item.once('done',(_event,state)=>{app.nativeLibraryRecipeDownload=state;});
    });
  },downloadedRecipe);
  await page.getByRole('button',{name:'Download saved recipe',exact:true}).click();
  await waitFor(()=>electron.evaluate(({app})=>app.nativeLibraryRecipeDownload==='completed'),'the raw recipe download');
  assert.deepEqual(JSON.parse(await readFile(downloadedRecipe,'utf8')),futureRecipe);
  assert.deepEqual((await rows())[0].recipe,futureRecipe);
  await electron.close();electron=undefined;
  assert.equal(await readFile(manifestPath,'utf8'),unsupportedManifest);
  assert.equal(digest(await readFile(futureSource)),sourceHash);
  assert.deepEqual(errors,[]);
  const report={id,sourceHash,originalBytes:sourceBytes.length,originalUnchanged:true,wrongOriginalUnchanged:true,
    nativePathsExposed:false,indexedDbRowsAcrossNativeWorkflow:0,recipeRestartAndRelinkVerified:true,wrongRelinkRejected:true,
    changedDuringLoadAndRelinkVerified:true,referenceRemovalPreservedOriginal:true,fileBackedAndLegacyDecodedParity:true,
    unsupportedRecipePreservedAfterRestart:true,unsupportedRecipeDownloadMatches:true,
    outputs:{before,after,legacy},decoded:decoded[0],pageErrors:errors};
  await writeFile(resolve(dir,'report.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({pass:true,dir,...report},null,2));
}catch(error){console.error(`Failed during ${stage}`);throw error;}
finally{
  clearTimeout(watchdog);
  if(electron){
    await electron.evaluate(({app})=>app.releaseSourceRead?.()).catch(()=>{});
    await electron.close();
  }
}
