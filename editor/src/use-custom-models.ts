import { useEffect, useRef, useState } from 'react';
import type {CustomModel} from './core/types';
import {customModelKey, listSavedCustomModels, loadSavedCustomModelBlob, saveCustomModelToLibrary, type SavedCustomModel} from './custom-model-storage';
import {t, message} from './i18n';

type ModelFile = {file:Blob;config:CustomModel};
type Candidate = Pick<CustomModel,'name'|'inputRange'|'outputRange'>;
const damaged = 'The saved model is missing or damaged. Choose it again; saved colour ranges are kept.';
const unreadable = 'Saved custom model storage could not be read. Choose the model file again; saved colour ranges are kept.';

// Only a worker that successfully validated these exact bytes can prime the cache.
export class ModelSessions {
  private hashes = new WeakMap<Blob,string>();
  private registered = new WeakMap<Worker,string>();
  accept(worker:Worker, file:Blob, config:CustomModel){
    this.hashes.set(file,config.sha256);
    this.registered.set(worker,customModelKey(config));
  }
  matches(worker:Worker|null, config:CustomModel){
    return !!worker && this.registered.get(worker)===customModelKey(config);
  }
  digest(file:Blob){return this.hashes.get(file);}
}

function validate(worker:Worker, file:Blob, candidate:Candidate, expectedConfig:CustomModel|undefined,
                  gen:number, signal:AbortSignal, sessions:ModelSessions):Promise<CustomModel>{
  return new Promise((resolve,reject)=>{
    const request=crypto.randomUUID();
    function cleanup(){
      worker.removeEventListener('message',receive);
      signal.removeEventListener('abort',stopped);
    }
    function stopped(){
      cleanup();
      reject(new Error(t('The processing worker stopped. Reopen the file, or refresh and try a smaller file.')));
    }
    function receive({data}:MessageEvent){
      if(data.request!==request)return;
      if(data.type==='custom-ready'){
        cleanup();
        sessions.accept(worker,file,data.config);
        resolve(data.config);
      }else if(data.type==='error'&&data.operation==='custom-model'){
        cleanup();
        reject(new Error(data.message==='Saved custom model is missing or damaged.'?t(damaged):message(data.message)));
      }
    }
    if(signal.aborted)return stopped();
    worker.addEventListener('message',receive);
    signal.addEventListener('abort',stopped,{once:true});
    try{
      worker.postMessage({type:'custom-model',gen,request,permission:true,blob:file,...candidate,expectedConfig,
        validatedSha256:sessions.digest(file)});
    }catch(error){cleanup();reject(error);}
  });
}

export function useCustomModels(notify:(text:string)=>void){
  const [savedModels,setSavedModels]=useState<SavedCustomModel[]>([]);
  const [modelsHydrated,setModelsHydrated]=useState(false);
  const [customModel,setCustomModel]=useState<CustomModel|null>(null);
  const [customFile,setCustomFile]=useState<Blob|null>(null);
  const [customLoading,setCustomLoading]=useState(false);
  const [customOpen,setCustomOpen]=useState(false);
  const [customError,setCustomError]=useState('');
  const [retryModel,setRetryModel]=useState<{id:string;apply:boolean}|null>(null);
  const [inputRange,setInputRange]=useState<CustomModel['inputRange']>('unit');
  const [outputRange,setOutputRange]=useState<CustomModel['outputRange']>('unit');
  const [customName,setCustomName]=useState('');
  const [customCandidate,setCustomCandidate]=useState<File|null>(null);
  const [sessions]=useState(()=>new ModelSessions());
  const failedCustomModelIds=useRef(new Set<string>());
  const pending=useRef<AbortController|null>(null);
  const customLoadingRef=useRef(false);
  useEffect(()=>{
    let cancelled=false;
    listSavedCustomModels().then(list=>{
      if(!cancelled)setSavedModels(list);
    }).catch(()=>{if(!cancelled)notify(t(unreadable));})
      .finally(()=>{if(!cancelled)setModelsHydrated(true);});
    return ()=>{cancelled=true;pending.current?.abort();};
  },[]);

  async function loadSavedModelForBatch(id:string):Promise<ModelFile|null>{
    if(customModel&&customFile&&customModelKey(customModel)===id)return {file:customFile,config:customModel};
    const saved=await loadSavedCustomModelBlob(id);
    return saved?.blob?{file:saved.blob,config:saved.config}:null;
  }

  async function loadModel(worker:Worker|null,gen:number,
    source:{id:string;expected?:CustomModel;apply:boolean}|{file:File;candidate:Candidate;save:boolean},
    apply?:(model:CustomModel)=>void){
    if(customLoadingRef.current||!worker)return;
    customLoadingRef.current=true;
    const controller=new AbortController();
    pending.current=controller;
    setCustomLoading(true);
    setCustomError('');
    try{
      let file:Blob, candidate:Candidate, expected:CustomModel|undefined;
      if('id' in source){
        const entry=source.expected??savedModels.find(item=>item.id===source.id)?.config;
        if(entry){setInputRange(entry.inputRange);setOutputRange(entry.outputRange);setCustomName(entry.name);}
        const loaded=await loadSavedModelForBatch(source.id).catch(()=>{throw new Error(t(unreadable));});
        if(!loaded||customModelKey(loaded.config)!==source.id)throw new Error(t(damaged));
        file=loaded.file;
        candidate=expected=loaded.config;
      }else{
        file=source.file;
        candidate=source.candidate;
      }
      const config=expected&&sessions.matches(worker,expected)&&sessions.digest(file)===expected.sha256
        ?expected:await validate(worker,file,candidate,expected,gen,controller.signal,sessions);
      failedCustomModelIds.current.delete(customModelKey(config));
      setCustomModel(config);setCustomFile(file);setRetryModel(null);
      setCustomCandidate(null);setCustomName('');setCustomOpen(false);
      apply?.(config);
      if('save' in source&&source.save){
        try{
          await saveCustomModelToLibrary(file,config);
          setSavedModels(await listSavedCustomModels());
          if(!apply)notify(t('Saved custom model {0}.',[config.name]));
        }catch(error){notify(error instanceof Error?message(error.message):t('The model loaded, but could not be saved for the next launch.'));}
      }else if('file' in source&&!apply)notify(t('Loaded custom model {0} for this session.',[config.name]));
    }catch(error){
      if('id' in source){
        failedCustomModelIds.current.add(source.id);
        setRetryModel({id:source.id,apply:source.apply});
      }
      setCustomError(error instanceof Error?error.message:t(damaged));
      setCustomOpen(true);
    }finally{
      pending.current=null;customLoadingRef.current=false;setCustomLoading(false);
    }
  }

  return {customModel,setCustomModel,customFile,setCustomFile,savedModels,setSavedModels,modelsHydrated,
    customOpen,setCustomOpen,customLoading,customLoadingRef,customError,setCustomError,retryModel,setRetryModel,
    customCandidate,setCustomCandidate,customName,setCustomName,inputRange,setInputRange,outputRange,setOutputRange,
    failedCustomModelIds,sessions,loadModel,loadSavedModelForBatch,stopValidation:()=>pending.current?.abort()};
}
