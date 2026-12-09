import {expect,it,vi} from 'vitest';
import {createDesktopVideoIO,DesktopSourceChangedError,type DesktopVideoIORequest} from '../src/desktop-video-io';
import {readMp4CreationDate} from '../src/core/media';

type TestTarget={stream:WritableStream<{position:number;data:Uint8Array}>};
vi.mock('mediabunny',()=>({
  CustomSource:class {},
  StreamTarget:class {constructor(readonly stream:TestTarget['stream']){}},
}));

it('backpressures writes, patches dates with positioned I/O, and finalizes without reading the video payload',async()=>{
  const chunkBytes=1024*1024, movieOffset=chunkBytes+8;
  const storage=new Uint8Array(movieOffset+28);
  const requests:DesktopVideoIORequest[]=[];
  let heldReply:(()=>void)|undefined;
  const io=createDesktopVideoIO(request=>{
    requests.push(request);
    function reply(value?:unknown){io.receive({type:'desktop-io-result',id:request.id,value});}
    if(request.action==='write'){
      storage.set(request.args.data,request.args.offset);
      if(request.args.offset===0){heldReply=()=>reply();return;}
    }
    if(request.action==='read')reply(storage.slice(request.args.offset,request.args.offset+request.args.length));
    else reply();
  });
  const output=io.output({token:'result'},()=>{},()=>{});
  const writer=(output.target as unknown as TestTarget).stream.getWriter();
  const fixture=new Uint8Array(storage.length),header=new DataView(fixture.buffer);
  function box(offset:number,size:number,type:string){
    header.setUint32(offset,size);
    fixture.set(new TextEncoder().encode(type),offset+4);
  }
  box(0,movieOffset,'mdat');
  fixture[chunkBytes]=37;
  box(movieOffset,28,'moov');
  box(movieOffset+8,20,'mvhd');

  const writing=writer.write({position:0,data:fixture});
  await vi.waitFor(()=>expect(heldReply).toBeTypeOf('function'));
  expect(requests).toHaveLength(1);
  heldReply?.();
  await writing;
  await writer.close();
  const date=new Date('2020-02-03T04:05:06Z');
  await expect(output.finish(date)).resolves.toEqual({result:{token:'result',size:fixture.length},datePatched:true});
  expect(requests.filter(request=>request.action==='write').map(({args})=>[args.offset,args.data.length])).toEqual([[0,chunkBytes],[chunkBytes,36],[movieOffset+20,4]]);
  const reads=requests.filter(request=>request.action==='read');
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every(({args})=>args.length<=16&&(args.offset===0||args.offset>=movieOffset))).toBe(true);
  expect(requests.at(-1)?.action).toBe('finalize');
  expect(storage[chunkBytes]).toBe(37);
  await expect(readMp4CreationDate(new Blob([storage]))).resolves.toEqual(date);
});

it('validates a potentially cached source through the host and propagates host errors',async()=>{
  const io=createDesktopVideoIO(request=>{
    expect(request).toEqual({type:'desktop-io',id:1,action:'read',args:{token:'source',offset:0,length:0}});
    io.receive({type:'desktop-io-result',id:request.id,error:'Source changed; reopen it.',code:'desktop-source-changed'});
  });
  const source=io.source({token:'source',size:100,name:'fixture.mp4'},()=>{});
  expect(source.wasChanged()).toBe(false);
  await expect(source.validate()).rejects.toThrow(DesktopSourceChangedError);
  expect(source.wasChanged()).toBe(true);
});

it('stops after a held write if cancellation wins and passes discard through the host',async()=>{
  const actions:string[]=[];
  let cancelled=false,releaseWrite:(()=>void)|undefined;
  const io=createDesktopVideoIO(request=>{
    actions.push(request.action);
    const reply=()=>io.receive({type:'desktop-io-result',id:request.id});
    if(request.action==='write')releaseWrite=reply;
    else reply();
  });
  const output=io.output({token:'result'},()=>{if(cancelled)throw new Error('Export cancelled.');},()=>{});
  const writer=(output.target as unknown as TestTarget).stream.getWriter();
  const writing=writer.write({position:0,data:new Uint8Array(2*1024*1024)});
  await vi.waitFor(()=>expect(releaseWrite).toBeTypeOf('function'));
  cancelled=true;
  releaseWrite?.();
  await expect(writing).rejects.toThrow('Export cancelled.');
  await io.cancel({token:'result'});
  expect(actions).toEqual(['write','cancel']);
});

it('times out when the renderer does not acknowledge file I/O',async()=>{
  vi.useFakeTimers();
  try{
    const io=createDesktopVideoIO(()=>{});
    const result=expect(io.cancel({token:'result'})).rejects.toThrow('Desktop video file access stopped responding.');
    await vi.advanceTimersByTimeAsync(60_000);
    await result;
  }finally{vi.useRealTimers();}
});
