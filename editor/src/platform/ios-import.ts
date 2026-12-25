import {Capacitor,registerPlugin,type PluginListenerHandle} from '@capacitor/core';
import {isVideo,mediaLimit,supportedMedia} from '../core/media';

export interface IOSShare {
  id:string; inbox:'local'|'shared'; name:string; url:string; type:string; bytes:number; addedAt:number;
}

interface IOSImportPlugin {
  listShares():Promise<{shares:IOSShare[];documentImportFailed:boolean}>;
  acknowledgeShare(options:Pick<IOSShare,'id'|'inbox'>):Promise<void>;
  addListener(name:'sharesAvailable',listener:()=>void):Promise<PluginListenerHandle>;
}

const inbox=registerPlugin<IOSImportPlugin>('ClearWaterImport');
const READ_BYTES=16*1024*1024;
export const isIOSImportAvailable=()=>Capacitor.getPlatform()==='ios'&&Capacitor.isPluginAvailable('ClearWaterImport');

export async function readIOSSharedFile(item:IOSShare,signal:AbortSignal):Promise<File> {
  const url=new URL(item.url);
  if(url.protocol!=='file:'||!supportedMedia(item)||!Number.isSafeInteger(item.bytes)||item.bytes<=0||item.bytes>mediaLimit(item,'ios-app')){
    throw new Error('Invalid shared file.');
  }
  const source=Capacitor.convertFileSrc(item.url);
  const ranged=isVideo(item)||item.bytes>READ_BYTES;
  const chunks:Blob[]=[];
  for(let offset=0;offset<item.bytes;offset+=READ_BYTES){
    const end=Math.min(offset+READ_BYTES,item.bytes)-1;
    const response=await fetch(source,{signal,...(ranged?{headers:{Range:`bytes=${offset}-${end}`}}:{})});
    if(!response.ok)throw new Error('Could not read the shared file.');
    if(ranged&&(response.status!==206||response.headers.get('Content-Range')!==`bytes ${offset}-${end}/${item.bytes}`)){
      throw new Error('Could not read the requested range of the shared file.');
    }
    const chunk=await response.blob();
    if(chunk.size!==end-offset+1)throw new Error('The shared file is incomplete.');
    chunks.push(chunk);
  }
  return new File(chunks,item.name,{type:item.type,lastModified:item.addedAt});
}

/** Keep an inbox copy until the consumer confirms that its library transaction committed. */
export function receiveIOSShares(
  onImport:(share:IOSShare,signal:AbortSignal)=>Promise<boolean>,
  onError:()=>void,
  onInitialComplete:()=>void
) {
  const controller=new AbortController();
  const {signal}=controller;
  let listening=false,running=false,requested=false,initial=true;
  const finishInitial=()=>{if(initial&&!signal.aborted){initial=false;onInitialComplete();}};
  const refresh=async()=>{
    if(signal.aborted)return;
    requested=true;
    if(!listening||running)return;
    running=true;
    try{
      while(requested&&!signal.aborted){
        requested=false;
        const result=await inbox.listShares();
        if(signal.aborted)return;
        if(result.documentImportFailed)onError();
        for(const share of result.shares){
          if(signal.aborted)return;
          try{
            if(await onImport(share,signal)&&!signal.aborted)await inbox.acknowledgeShare({id:share.id,inbox:share.inbox});
          }catch{if(!signal.aborted)onError();}
        }
      }
    }catch{if(!signal.aborted)onError();}
    finally{
      running=false;
      if(requested&&!signal.aborted)void refresh();
      else finishInitial();
    }
  };
  const listener=inbox.addListener('sharesAvailable',()=>void refresh());
  void listener.then(()=>{listening=true;return refresh();}).catch(()=>{if(!signal.aborted){onError();finishInitial();}});
  return {refresh,dispose(){controller.abort();void listener.then(handle=>handle.remove()).catch(()=>{});}};
}
