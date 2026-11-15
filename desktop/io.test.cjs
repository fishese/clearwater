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
