import {CustomSource,StreamTarget} from 'mediabunny';
import type {VideoMetadataSource} from './core/media';

const CHUNK_BYTES=1024*1024;
const MAX_METADATA_BYTES=64*CHUNK_BYTES;
const IO_TIMEOUT_MS=60_000;

export interface DesktopVideoSource {token:string;size:number;name:string;lastModified?:number;windowsLinkedLimits?:true}
export interface DesktopVideoOutput {token:string}
export interface DesktopVideoResult extends DesktopVideoOutput {size:number}

type DesktopVideoOperation=
  | {action:'read';args:{token:string;offset:number;length:number}}
  | {action:'write';args:{token:string;offset:number;data:Uint8Array}}
  | {action:'finalize'|'cancel';args:DesktopVideoOutput};
export type DesktopVideoIORequest={type:'desktop-io';id:number}&DesktopVideoOperation;
export interface DesktopVideoIOReply {type:'desktop-io-result';id:number;value?:unknown;error?:string;code?:'desktop-source-changed'}
export class DesktopSourceChangedError extends Error {}

export function createDesktopVideoIO(send:(request:DesktopVideoIORequest)=>void){
  let sequence=0;
  const pending=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();

  function invoke(operation:DesktopVideoOperation){
    return new Promise<unknown>((resolve,reject)=>{
      const id=++sequence;
      const timer=setTimeout(()=>{
        pending.delete(id);
        reject(new Error('Desktop video file access stopped responding.'));
      },IO_TIMEOUT_MS);
      pending.set(id,{resolve,reject,timer});
      try{send({type:'desktop-io',id,...operation});}
      catch(error){clearTimeout(timer);pending.delete(id);reject(error);}
    });
  }

  function receive(reply:DesktopVideoIOReply){
    const request=pending.get(reply.id);
    if(!request)return;
    clearTimeout(request.timer);
    pending.delete(reply.id);
    if(reply.code==='desktop-source-changed')request.reject(new DesktopSourceChangedError(reply.error));
    else if(reply.error!==undefined)request.reject(new Error(reply.error));
    else request.resolve(reply.value);
  }

  async function read(token:string,offset:number,length:number){
    const bytes=await invoke({action:'read',args:{token,offset,length}});
    if(!(bytes instanceof Uint8Array)||bytes.byteLength!==length)throw new Error('Could not read the video file.');
    return bytes;
  }

  function source(file:DesktopVideoSource,check:()=>void){
    let changed=false;
    async function readSource(offset:number,length:number){
      try{return await read(file.token,offset,length);}
      catch(error){if(error instanceof DesktopSourceChangedError)changed=true;throw error;}
    }
    const input=new CustomSource({getSize:()=>file.size,maxCacheSize:4*CHUNK_BYTES,read(start,end){
      let offset=start;
      return new ReadableStream<Uint8Array>({async pull(controller){
        if(offset===end){controller.close();return;}
        const bytes=await readSource(offset,Math.min(CHUNK_BYTES,end-offset));
        offset+=bytes.byteLength;
        controller.enqueue(bytes);
        if(offset===end)controller.close();
      }},{highWaterMark:0});
    }});
    const metadata:VideoMetadataSource={size:file.size,slice(start,end){return {async arrayBuffer(){
      if(end-start>MAX_METADATA_BYTES)throw new Error('Video metadata exceeds the read budget.');
      const bytes=new Uint8Array(end-start);
      for(let offset=start;offset<end;offset+=CHUNK_BYTES){
        check();
        bytes.set(await readSource(offset,Math.min(CHUNK_BYTES,end-offset)),offset-start);
      }
      check();
      return bytes.buffer;
    }};}};
    return {input,metadata,wasChanged:()=>changed,async validate(){await readSource(0,0);}};
  }

  function output({token}:DesktopVideoOutput,check:()=>void,onWrite:()=>void){
    let bytes=0;
    const target=new StreamTarget(new WritableStream({async write(chunk){
      check();
      for(let offset=0;offset<chunk.data.byteLength;offset+=CHUNK_BYTES){
        const data=chunk.data.slice(offset,offset+CHUNK_BYTES);
        await invoke({action:'write',args:{token,offset:chunk.position+offset,data}});
        onWrite();
        check();
      }
      bytes=Math.max(bytes,chunk.position+chunk.data.byteLength);
    }},{highWaterMark:1}),{chunked:true,chunkSize:CHUNK_BYTES});

    return {target,async finish(date?:Date):Promise<{result:DesktopVideoResult;datePatched:boolean}>{
      if(bytes===0)throw new Error('Video export produced no output.');
      const datePatched=date?await patchDesktopCreationDate(bytes,date,async(offset,length)=>{
        check();
        return read(token,offset,length);
      },async(offset,data)=>{
        check();
        await invoke({action:'write',args:{token,offset,data}});
      }):false;
      check();
      await invoke({action:'finalize',args:{token}});
      return {result:{token,size:bytes},datePatched};
    }};
  }

  return {receive,source,output,cancel:({token}:DesktopVideoOutput)=>invoke({action:'cancel',args:{token}})};
}

/** Update only the MP4 headers that carry creation time. Skip media payloads. */
async function patchDesktopCreationDate(size:number,date:Date,read:(offset:number,length:number)=>Promise<Uint8Array>,write:(offset:number,data:Uint8Array)=>Promise<void>){
  const time=date.getTime();
  if(!Number.isFinite(time))return false;
  const seconds=BigInt(Math.floor(time/1000)+2_082_844_800);
  if(seconds<=0n)return false;
  let patched=false,boxes=0;
  async function scan(start:number,end:number,depth:number){
    if(depth>4)return;
    for(let offset=start;offset+8<=end&&boxes++<4096;){
      const data=await read(offset,Math.min(16,end-offset));
      const view=new DataView(data.buffer,data.byteOffset,data.byteLength);
      const kind=String.fromCharCode(...data.subarray(4,8));
      let size=view.getUint32(0),header=8;
      if(size===1){
        if(data.byteLength<16)return;
        size=Number(view.getBigUint64(8));header=16;
      }else if(size===0)size=end-offset;
      if(!Number.isSafeInteger(size)||size<header||offset+size>end)return;
      const payload=size-header;
      if(['moov','trak','mdia'].includes(kind))await scan(offset+header,offset+size,depth+1);
      else if(['mvhd','tkhd','mdhd'].includes(kind)&&payload>=12){
        const prefix=await read(offset+header,1);
        const width=prefix[0]===0&&seconds<=0xffff_ffffn?4:prefix[0]===1&&payload>=20?8:0;
        if(width){
          const patch=new Uint8Array(width),value=new DataView(patch.buffer);
          if(width===4)value.setUint32(0,Number(seconds));
          else value.setBigUint64(0,seconds);
          await write(offset+header+4,patch);
          patched=true;
        }
      }
      offset+=size;
    }
  }
  await scan(0,size,0);
  return patched;
}
