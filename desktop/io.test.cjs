const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {createFileIO,MAX_CHUNK,MAX_OUTPUT}=require('./io.cjs');
test('positioned output rewrites headers, persists finalized bytes and bounds individual requests',async()=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'clearwater-io-test-'));
  const io=await createFileIO({tempRoot:base});
  try{
    const source=path.join(base,'source.mp4');await fs.writeFile(source,Buffer.from('original'));
    const opened=await io.openSource(source);
    assert.equal(Buffer.from(await io.read({token:opened.token,offset:1,length:3})).toString(),'rig');
    await assert.rejects(io.write({token:opened.token,offset:0,data:new Uint8Array([0])}),/Invalid write/);
    const out=await io.createOutput();
    await io.write({token:out.token,offset:4,data:Buffer.from('payload')});
    await io.write({token:out.token,offset:0,data:Buffer.from('HEAD')});
    await io.write({token:out.token,offset:1,data:Buffer.from('xx')});
    assert.equal(Buffer.from(await io.read({token:out.token,offset:0,length:11})).toString(),'HxxDpayload');
    await assert.rejects(io.write({token:out.token,offset:0,data:new Uint8Array(MAX_CHUNK+1)}),/Invalid write/);
    await assert.rejects(io.write({token:out.token,offset:MAX_OUTPUT,data:new Uint8Array([1])}),/Invalid write/);
    await assert.rejects(io.read({token:opened.token,offset:-1,length:1}),/Invalid read/);
    await assert.rejects(io.read({token:'unknown',offset:0,length:1}),/closed/);
    const result=await io.finalize(out);assert.equal(result.size,11);
    assert.equal((await fs.readFile(io.resultPath(out.token))).toString(),'HxxDpayload');
    await assert.rejects(io.cancel(out),/unfinished/);
    assert.equal((await fs.readFile(source)).toString(),'original');
    await io.closeSource(opened);
  }finally{await io.close();await fs.rm(base,{recursive:true,force:true});}
});
test('cancel removes only its partial output; changed source is rejected',async()=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'clearwater-io-test-'));const io=await createFileIO({tempRoot:base});
  try{
    const source=path.join(base,'source.mp4');await fs.writeFile(source,'a');const opened=await io.openSource(source);
    const out=await io.createOutput();await io.write({token:out.token,offset:0,data:Buffer.from('partial')});await io.cancel(out);
    await assert.rejects(io.read({token:out.token,offset:0,length:1}),/closed/);
    await fs.writeFile(source,'changed');await assert.rejects(io.read({token:opened.token,offset:0,length:1}),/changed/);
    assert.equal((await fs.readFile(source)).toString(),'changed');
  }finally{await io.close();await fs.rm(base,{recursive:true,force:true});}
});

test('desktop Save As preserves originals, handles destination collisions and cleans managed output',async t=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'clearwater-io-test-'));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const io=await createFileIO({tempRoot:base,retainFinalized:false});
  try{
    const original=path.join(base,'original.mp4');
    await fs.writeFile(original,'original');
    const source=await io.openSource(original);
    const out=await io.createOutput();
    await io.write({...out,offset:0,data:Buffer.from('restored')});
    await assert.rejects(io.saveOutput({...out,destination:original}),/unfinished/);
    await io.finalize(out);
    const temporary=io.resultPath(out.token);
    await assert.rejects(io.saveOutput({...out,destination:original}),/already exists/);
    assert.equal(await fs.readFile(original,'utf8'),'original');
    assert.equal(await fs.readFile(temporary,'utf8'),'restored');

    const destination=path.join(base,'edited.mp4');
    assert.deepEqual(await io.saveOutput({...out,destination,isCancelled:()=>true}),{status:'cancelled'});
    await assert.rejects(fs.stat(destination),{code:'ENOENT'});
    assert.equal(await fs.readFile(temporary,'utf8'),'restored');
    const link=fs.link;
    const collision=t.mock.method(fs,'link',async (staged,target)=>{
      await fs.writeFile(target,'concurrent file',{flag:'wx'});
      return link(staged,target);
    });
    await assert.rejects(io.saveOutput({...out,destination}),{code:'EEXIST'});
    collision.mock.restore();
    assert.equal(await fs.readFile(destination,'utf8'),'concurrent file');
    await fs.unlink(destination);
    assert.deepEqual(await io.saveOutput({...out,destination}),{status:'saved',name:'edited.mp4'});
    await assert.rejects(fs.stat(temporary),{code:'ENOENT'});
    await io.cancel(out);
    await io.closeSource(source);
    assert.equal(await fs.readFile(destination,'utf8'),'restored');
  }finally{await io.close();}
  assert.deepEqual((await fs.readdir(base)).sort(),['edited.mp4','original.mp4']);
});

test('closing production desktop I/O removes unfinished and unsaved exports',async t=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'clearwater-io-test-'));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const io=await createFileIO({tempRoot:base,retainFinalized:false});
  try{
    const ready=await io.createOutput();
    await io.write({...ready,offset:0,data:Buffer.from('ready')});
    await io.finalize(ready);
    await io.createOutput();
    await assert.rejects(io.createOutput(),/Save or discard/);
    await io.cancel(ready);
    await assert.rejects(io.read({...ready,offset:0,length:1}),/closed/);
    await io.finalize(await io.createOutput());
  }finally{await io.close();}
  assert.deepEqual(await fs.readdir(base),[]);
});

test('startup stale temp sweep removes abandoned crash-remnant directories without touching user files',async t=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'clearwater-stale-test-'));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const staleDir=path.join(base,'clearwater-desktop-crashed123');
  await fs.mkdir(staleDir);
  await fs.writeFile(path.join(staleDir,'abandoned.partial'),'partial');
  await fs.writeFile(path.join(staleDir,'unsaved.mp4'),'mp4');
  await fs.writeFile(path.join(base,'keep.txt'),'keep');
  const io=await createFileIO({tempRoot:base,retainFinalized:false,cleanupStale:true});
  try{
    await assert.rejects(fs.stat(staleDir),{code:'ENOENT'});
    assert.equal(await fs.readFile(path.join(base,'keep.txt'),'utf8'),'keep');
  }finally{await io.close();}
});
