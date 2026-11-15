/// <reference lib="webworker" />
// Isolated feasibility path. Production web/mobile workers are unchanged.
import {Input, CustomSource, CanvasSink, MP4, QTFF, Conversion, Output, Mp4OutputFormat, StreamTarget} from '../editor/node_modules/mediabunny';
import {analyse, makeRecipe, renderPixels} from '../editor/src/core/engine';
import {hasHdrTransfer, isDolbyVisionCodec, hasDolbyVisionMetadata} from '../editor/src/core/video-hdr';
import {readMp4CreationDate} from '../editor/src/core/media';

const worker = self as unknown as DedicatedWorkerGlobalScope;
const CHUNK=1024*1024;
type Invoke=(action:string,args?:unknown)=>Promise<any>;
let conversion:Conversion|undefined, cancelled=false,committing=false;
let sequence=0;
const requests=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void}>();
const invoke:Invoke=(action,args)=>new Promise((resolve,reject)=>{const id=++sequence;requests.set(id,{resolve,reject});worker.postMessage({type:'io',id,action,args});});
function check(){if(cancelled)throw Error('Export cancelled.');}
async function readRange(token:string,offset:number,length:number){check();return new Uint8Array(await invoke('read',{token,offset,length}));}
function rangeBlob(token:string,size:number):Blob {
  // Only bounded slice().arrayBuffer() calls are used by the shared metadata readers.
  return {size,slice:(start=0,end=size)=>({arrayBuffer:async()=>{
    if(end-start>64*1024*1024)throw Error('Metadata exceeds prototype budget.');
    const result=new Uint8Array(end-start);
    for(let offset=start;offset<end;offset+=CHUNK)result.set(await readRange(token,offset,Math.min(CHUNK,end-offset)),offset-start);
    return result.buffer;
  }})} as Blob;
}
async function patchDate(token:string,size:number,date:Date){
  const seconds=BigInt(Math.floor(date.getTime()/1000)+2082844800);let count=0,boxes=0;
  const scan=async(start:number,end:number,depth:number):Promise<void>=>{
    if(depth>4)return;
    for(let offset=start;offset+8<=end&&boxes++<4096;){
      const data=await readRange(token,offset,Math.min(16,end-offset)),view=new DataView(data.buffer,data.byteOffset,data.byteLength);
      const kind=String.fromCharCode(...data.subarray(4,8));let size=view.getUint32(0),header=8;
      if(size===1){if(data.length<16)return;size=Number(view.getBigUint64(8));header=16;}else if(size===0)size=end-offset;
      if(!Number.isSafeInteger(size)||size<header||offset+size>end)return;
      if(['moov','trak','mdia'].includes(kind))await scan(offset+header,offset+size,depth+1);
      if(['mvhd','tkhd','mdhd'].includes(kind)&&size-header>=12){
        const prefix=await readRange(token,offset+header,Math.min(20,size-header)),v=new DataView(prefix.buffer,prefix.byteOffset,prefix.byteLength);
        const version=v.getUint8(0),width=version===0?4:version===1?8:0;
        if(width&&seconds>0n&&(width===8||seconds<=0xffffffffn)&&prefix.length>=4+width){
          const patch=new Uint8Array(width),pv=new DataView(patch.buffer);if(width===4)pv.setUint32(0,Number(seconds));else pv.setBigUint64(0,seconds);
          await invoke('write',{token,offset:offset+header+4,data:patch});count++;
        }
      }
      offset+=size;
    }
  };
  await scan(0,size,0);return count;
}
async function run(source:{token:string;size:number;name:string}){
  let input:Input|undefined,outputToken:string|undefined,canvas:OffscreenCanvas|undefined;
  cancelled=false;committing=false;const began=performance.now();let frames=0,bytes=0,maxWrite=0;
  try {
    input=new Input({formats:[MP4,QTFF],source:new CustomSource({getSize:()=>source.size,maxCacheSize:4*CHUNK,prefetchProfile:'none',read:(start,end)=>{
      let offset=start;
      return new ReadableStream<Uint8Array>({async pull(controller){try{check();const length=Math.min(CHUNK,end-offset);if(length){const data=await readRange(source.token,offset,length);offset+=data.length;controller.enqueue(data);}if(offset===end)controller.close();}catch(error){controller.error(error);}}},{highWaterMark:0});
    }})});
    const track=await input.getPrimaryVideoTrack();if(!track)throw Error('No video track.');
    const width=await track.getDisplayWidth(),height=await track.getDisplayHeight(),duration=await input.computeDuration();
    if(width*height>3840*2160||duration>3600)throw Error('Prototype budget is 4K and 60 minutes.');
    if(hasHdrTransfer(await track.getColorSpace())||isDolbyVisionCodec(await track.getCodecParameterString())||await hasDolbyVisionMetadata(rangeBlob(source.token,source.size)))throw Error('Prototype supports SDR only.');
    const creation=await readMp4CreationDate(rangeBlob(source.token,source.size));
    const preview=new CanvasSink(track,{width:Math.min(width,960),height:Math.max(2,Math.round(height*Math.min(1,960/width))),fit:'fill',poolSize:1});
    const sample=await preview.getCanvas(await track.getFirstTimestamp());if(!sample)throw Error('Preview decode failed.');
    const pc=sample.canvas.getContext('2d')! as OffscreenCanvasRenderingContext2D,image=pc.getImageData(0,0,sample.canvas.width,sample.canvas.height);
    const recipe=makeRecipe(analyse(image.data,image.width,image.height)); // Shared Balanced correction; AI sampling is a separate gate.
    worker.postMessage({type:'preview',width,height,duration,readyMs:performance.now()-began});check();
    const token:string=(await invoke('createOutput')).token;outputToken=token;
    const target=new StreamTarget(new WritableStream({async write(chunk){check();
      for(let start=0;start<chunk.data.length;start+=CHUNK){const data=chunk.data.slice(start,start+CHUNK);maxWrite=Math.max(maxWrite,data.length);await invoke('write',{token,offset:chunk.position+start,data});check();}
      bytes=Math.max(bytes,chunk.position+chunk.data.length);
    }},{highWaterMark:1}),{chunked:true,chunkSize:CHUNK});
    const output=new Output({format:new Mp4OutputFormat({fastStart:false}),target});
    canvas=new OffscreenCanvas(width,height);const c=canvas.getContext('2d',{willReadFrequently:true,colorSpace:'srgb'})!;
    conversion=await Conversion.init({input,output,tracks:'primary',showWarnings:false,video:{codec:'avc',width,height,fit:'fill',bitrate:8_000_000,forceTranscode:true,allowTransformationMetadata:false,process(sample){check();sample.draw(c,0,0,width,height);const image=c.getImageData(0,0,width,height);c.putImageData(new ImageData(renderPixels(image.data,recipe),width,height),0,0);frames++;return canvas!;}},audio:{codec:'aac'}});
    if(!conversion.isValid||!conversion.utilizedTracks.some(t=>t.isVideoTrack()))throw Error('H.264 encoder unavailable.');
    if(await input.getPrimaryAudioTrack()&&!conversion.utilizedTracks.some(t=>t.isAudioTrack()))throw Error('Audio could not be retained.');
    conversion.onProgress=progress=>worker.postMessage({type:'progress',progress,frames,bytes});
    await conversion.execute();check();
    const patched=creation?await patchDate(token,bytes,creation):0;check();
    // Explicit commit point: cancellation is available until finalization begins.
    // fsync/rename are indivisible host operations and cannot be safely rolled back.
    committing=true;worker.postMessage({type:'finalizing',message:'Finishing file; cancellation has ended.'});
    const result=await invoke('finalize',{token});outputToken=undefined;
    worker.postMessage({type:'complete',result,frames,bytes,maxWrite,elapsedMs:performance.now()-began,metadataPatched:patched,engine:'balanced'});
  }catch(error){await conversion?.cancel().catch(()=>{});worker.postMessage({type:'error',message:error instanceof Error?error.message:String(error),cancelled});}
  finally{conversion=undefined;if(canvas)canvas.width=canvas.height=1;input?.dispose();if(outputToken)await invoke('cancel',{token:outputToken}).catch(()=>{});await invoke('closeSource',{token:source.token}).catch(()=>{});}
}
let running=false;
worker.onmessage=({data})=>{
  if(data.type==='io-result'){const pending=requests.get(data.id);if(pending){requests.delete(data.id);data.error?pending.reject(Error(data.error)):pending.resolve(data.value);}return;}
  if(data.type==='cancel'){if(!committing){cancelled=true;void conversion?.cancel();}return;}
  if(data.type==='run'&&!running){running=true;void run(data.source).finally(()=>{running=false;worker.postMessage({type:'idle'});});}
};
