import {useRef,useState} from 'react';
import {shareExport,supportsFileShare} from './export-share';
import {isAndroid} from './native';
import {t} from './i18n';

export function useExportSharing(saving:boolean,exporting:boolean,setSaving:(value:boolean)=>void,notify:(text:string)=>void){
  const [shareReady,setShareReady]=useState<{blob:Blob;name:string}|null>(null);
  const [iosWebSave,setIosWebSave]=useState<{blob:Blob;name:string}|null>(null);
  const iosWebShareLock=useRef(false);
  async function shareReadyFile(){
    const readyFile=shareReady;if(!readyFile||saving||exporting||!supportsFileShare())return;
    try{await shareExport(readyFile.blob,readyFile.name);if(isAndroid())setShareReady(null);}
    catch(error){if(!(error instanceof DOMException&&error.name==='AbortError'))notify(t('Could not share the restored file. Try Share now again.'));}
  }
  async function confirmIOSWebSave(){
    const ready=iosWebSave;if(!ready||saving||exporting||iosWebShareLock.current)return;
    iosWebShareLock.current=true;setSaving(true);
    try{await shareExport(ready.blob,ready.name);setIosWebSave(null);}
    catch(error){if(!(error instanceof DOMException&&error.name==='AbortError'))notify(t('Could not share the restored file. Try Share now again.'));}
    finally{iosWebShareLock.current=false;setSaving(false);}
  }
  return {shareReady,setShareReady,iosWebSave,setIosWebSave,shareReadyFile,confirmIOSWebSave};
}
