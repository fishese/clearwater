import type {CustomModel} from './core/types';
import {isAndroid,readRememberedAndroidModel,saveRememberedAndroidModel,clearRememberedAndroidModelFile,forgetRememberedAndroidModel} from './native';

const DB='clearwater-custom-model';
const DB_VERSION=3;
const STORE='model';
const MODELS_STORE='models';
const METADATA_STORE='model-metadata';
const MAX_SAVED_MODELS=10;
const MAX_MODEL_BYTES=64*1024*1024;

export interface RememberedCustomModel {config:CustomModel;blob:Blob|null}
export interface SavedCustomModel {id:string;config:CustomModel;size:number;savedAt:number}
interface StoredCustomModelRecord {id:string;config:CustomModel;blob:Blob|null;size:number;savedAt:number}

export function customModelKey(config:Pick<CustomModel,'sha256'|'inputRange'|'outputRange'>):string{
 return `${config.sha256}:${config.inputRange}:${config.outputRange}`;
}

function validConfig(value:unknown):value is CustomModel {
 const model=value as CustomModel|null;
 return !!model&&typeof model.sha256==='string'&&/^[a-f0-9]{64}$/.test(model.sha256)&&typeof model.name==='string'&&model.name.length<=255&&['unit','signed'].includes(model.inputRange)&&['unit','signed'].includes(model.outputRange);
}

function validStoredRecord(value:unknown):value is SavedCustomModel {
 const record=value as SavedCustomModel|null;
 return !!record&&typeof record.id==='string'&&record.id.length>0&&validConfig(record.config)&&record.config.name.trim().length>0;
}

function toSavedCustomModel(record:StoredCustomModelRecord):SavedCustomModel{
 const size=typeof record.size==='number'&&Number.isFinite(record.size)&&record.size>=0?record.size:(record.blob instanceof Blob?record.blob.size:0);
 const savedAt=typeof record.savedAt==='number'&&Number.isFinite(record.savedAt)?record.savedAt:0;
 return {id:record.id,config:record.config,size,savedAt};
}

function openModelDb():Promise<IDBDatabase>{
 return new Promise((resolve,reject)=>{
  const request=indexedDB.open(DB,DB_VERSION);
  let blocked=false;
  request.onupgradeneeded=()=>{
   const db=request.result;
   if(!db.objectStoreNames.contains(STORE))db.createObjectStore(STORE);
   const hasModels=db.objectStoreNames.contains(MODELS_STORE);
   if(!hasModels)db.createObjectStore(MODELS_STORE,{keyPath:'id'});
   const metadata=db.createObjectStore(METADATA_STORE,{keyPath:'id'});
   if(hasModels){
    const cursorRequest=request.transaction!.objectStore(MODELS_STORE).openCursor();
    cursorRequest.onsuccess=()=>{
     const cursor=cursorRequest.result;
     if(!cursor)return;
     const record=cursor.value as StoredCustomModelRecord;
     if(validStoredRecord(record))metadata.put(toSavedCustomModel(record));
     cursor.continue();
    };
   }
  };
  request.onsuccess=()=>{
   const db=request.result;
   if(blocked){db.close();return;}
   db.onversionchange=()=>db.close();
   resolve(db);
  };
  request.onerror=()=>reject(request.error??new Error('Could not open custom model storage.'));
  request.onblocked=()=>{
   blocked=true;
   reject(new Error('Saved custom model storage is busy in another tab.'));
  };
 });
}

async function runTransaction<T>(
 storeNames:string|string[],
 mode:IDBTransactionMode,
 run:(tx:IDBTransaction,fail:(error:Error)=>void)=>()=>T,
):Promise<T>{
 const db=await openModelDb();
 let tx:IDBTransaction;
 try{
  tx=db.transaction(storeNames,mode);
 }catch(error){
  db.close();
  throw error;
 }
 return new Promise((resolve,reject)=>{
  let settled=false;
  let customError:Error|undefined;
  let getValue:(()=>T)|undefined;
  const finishReject=(error:unknown)=>{
   if(settled)return;
   settled=true;
   db.close();
   reject(error);
  };
  const fail=(error:Error)=>{
   customError=error;
   try{tx.abort?.();}catch{
    // Mocked transactions without abort() fall back to immediate rejection.
   }
   finishReject(error);
  };
  tx.oncomplete=()=>{
   if(settled)return;
   settled=true;
   db.close();
   try{resolve(getValue!());}catch(error){reject(error);}
  };
  tx.onerror=()=>finishReject(customError??tx.error??new Error('Saved custom model storage failed.'));
  tx.onabort=()=>finishReject(customError??tx.error??new Error('Saved custom model storage was aborted.'));
  try{
   getValue=run(tx,fail);
  }catch(error){
   try{tx.abort?.();}catch{
    // Ignore abort errors when already failing synchronously.
   }
   finishReject(error);
  }
 });
}

async function request<T>(mode:IDBTransactionMode,run:(store:IDBObjectStore)=>IDBRequest<T>,storeName=STORE):Promise<T>{
 return runTransaction(storeName,mode,tx=>{
  const r=run(tx.objectStore(storeName));
  let result:T;
  r.onsuccess=()=>{result=r.result;};
  return ()=>result;
 });
}

function sortedModels(rows:unknown[]):SavedCustomModel[]{
 return rows.filter(validStoredRecord).sort((a,b)=>b.savedAt-a.savedAt);
}

function writeModel(tx:IDBTransaction,metadata:SavedCustomModel,blob:Blob){
 tx.objectStore(METADATA_STORE).put(metadata);
 tx.objectStore(MODELS_STORE).put({id:metadata.id,blob});
}

export async function listSavedCustomModels():Promise<SavedCustomModel[]>{
 const models=await request('readonly',store=>store.getAll(),METADATA_STORE);
 if(models.length>0)return sortedModels(models);

 let candidate:RememberedCustomModel|null=null;
 const legacyRecord=await request('readonly',store=>store.get('current')) as {config?:unknown;blob?:unknown}|undefined;
 if(legacyRecord&&validConfig(legacyRecord.config)&&legacyRecord.config.name.trim().length>0&&legacyRecord.blob instanceof Blob&&legacyRecord.blob.size>0&&legacyRecord.blob.size<=MAX_MODEL_BYTES){
  candidate={config:legacyRecord.config,blob:legacyRecord.blob};
 }else if(isAndroid()){
  const androidSaved=await readRememberedAndroidModel().catch(()=>null);
  if(androidSaved&&validConfig(androidSaved.config)&&androidSaved.config.name.trim().length>0&&androidSaved.blob instanceof Blob&&androidSaved.blob.size>0&&androidSaved.blob.size<=MAX_MODEL_BYTES){
   candidate={config:androidSaved.config,blob:androidSaved.blob};
  }
 }
 if(!candidate||!candidate.blob)return [];

 const migratedConfig:CustomModel={...candidate.config,name:candidate.config.name.trim()};
 const migrated:SavedCustomModel={
  id:customModelKey(migratedConfig),
  config:migratedConfig,
  size:candidate.blob.size,
  savedAt:Date.now(),
 };
 const blob=candidate.blob;
 return runTransaction([METADATA_STORE,MODELS_STORE],'readwrite',tx=>{
  const store=tx.objectStore(METADATA_STORE);
  const existingReq=store.getAll();
  let rows:unknown[]=[];
  existingReq.onsuccess=()=>{
   rows=existingReq.result;
   if(rows.length===0){
    writeModel(tx,migrated,blob);
    rows=[migrated];
   }
  };
  return ()=>sortedModels(rows);
 });
}

export async function loadSavedCustomModelBlob(id:string):Promise<{config:CustomModel;blob:Blob|null}|null>{
 return runTransaction([METADATA_STORE,MODELS_STORE],'readonly',tx=>{
  const metadata=tx.objectStore(METADATA_STORE).get(id);
  const bytes=tx.objectStore(MODELS_STORE).get(id);
  return ()=>{
   if(!metadata.result)return null;
   if(!validConfig(metadata.result.config))throw new Error('Saved custom model settings are damaged.');
   const blob=bytes.result?.blob;
   return {config:metadata.result.config,blob:blob instanceof Blob?blob:null};
  };
 });
}

export async function saveCustomModelToLibrary(blob:Blob,config:CustomModel):Promise<SavedCustomModel>{
 if(!validConfig(config))throw new Error('Invalid custom model settings.');
 const trimmedName=config.name.trim();
 if(!trimmedName||trimmedName.length>255)throw new Error('Invalid custom model settings.');
 if(!(blob instanceof Blob)||blob.size<=0||blob.size>MAX_MODEL_BYTES)throw new Error('Invalid custom model settings.');
 const normalizedConfig:CustomModel={...config,name:trimmedName};
 const id=customModelKey(normalizedConfig);
 const savedAt=Date.now();
 const record:SavedCustomModel={id,config:normalizedConfig,size:blob.size,savedAt};
 const saved=await runTransaction([METADATA_STORE,MODELS_STORE],'readwrite',(tx,fail)=>{
  const keys=tx.objectStore(METADATA_STORE).getAllKeys();
  keys.onsuccess=()=>{
   if(keys.result.length>=MAX_SAVED_MODELS&&!keys.result.includes(id)){
    fail(new Error('You can save up to 10 custom models. Remove one in Settings first.'));
    return;
   }
   writeModel(tx,record,blob);
  };
  return ()=>record;
 });
 if(isAndroid())void saveRememberedAndroidModel(blob,normalizedConfig).catch(()=>{});
 return saved;
}

export async function renameSavedCustomModel(id:string,name:string):Promise<SavedCustomModel>{
 const trimmed=typeof name==='string'?name.trim():'';
 if(trimmed.length<1||trimmed.length>255)throw new Error('Custom model name must be between 1 and 255 characters.');
 return runTransaction(METADATA_STORE,'readwrite',(tx,fail)=>{
  const store=tx.objectStore(METADATA_STORE);
  const getReq=store.get(id);
  let updated:SavedCustomModel|undefined;
  getReq.onsuccess=()=>{
   const existing=getReq.result as SavedCustomModel|undefined;
   if(!existing){
    fail(new Error('Saved custom model was not found.'));
    return;
   }
   if(!validConfig(existing.config)){
    fail(new Error('Saved custom model settings are damaged.'));
    return;
   }
   const nextRecord:SavedCustomModel={...existing,config:{...existing.config,name:trimmed}};
   store.put(nextRecord);
   updated=nextRecord;
  };
  return ()=>{
   if(!updated)throw new Error('Saved custom model was not found.');
   return updated;
  };
 });
}

export async function deleteSavedCustomModel(id:string):Promise<void>{
 const isEmpty=await runTransaction([METADATA_STORE,MODELS_STORE,STORE],'readwrite',tx=>{
  const metadata=tx.objectStore(METADATA_STORE);
  const modelsStore=tx.objectStore(MODELS_STORE);
  const legacyStore=tx.objectStore(STORE);
  modelsStore.delete(id);
  metadata.delete(id);
  const legacyReq=legacyStore.get('current');
  legacyReq.onsuccess=()=>{
   const legacy=legacyReq.result as {config?:unknown}|undefined;
   if(legacy&&validConfig(legacy.config)&&customModelKey(legacy.config)===id){
    legacyStore.delete('current');
   }
  };
  const remainingReq=metadata.count();
  return ()=>remainingReq.result===0;
 });
 if(isAndroid()&&isEmpty)await forgetRememberedAndroidModel().catch(()=>{});
}

export async function rememberCustomModel(blob:Blob,config:CustomModel){
 if(!validConfig(config)||blob.size<=0||blob.size>MAX_MODEL_BYTES)throw new Error('Invalid custom model settings.');
 if(isAndroid())return saveRememberedAndroidModel(blob,config);
 // A single IDB put commits the descriptor and bytes together, preserving the previous record if quota fails.
 await request('readwrite',store=>store.put({config,blob},'current'));
}
export async function loadRememberedCustomModel():Promise<RememberedCustomModel|null>{
 if(isAndroid()){
  const saved=await readRememberedAndroidModel();if(!saved)return null;
  return {config:saved.config,blob:saved.blob};
 }
 const saved=await request<unknown>('readonly',store=>store.get('current')) as {config?:unknown;blob?:Blob}|undefined;
 if(!saved)return null;
 if(!validConfig(saved.config))throw new Error('Saved custom model settings are damaged.');
 return {config:saved.config,blob:saved.blob instanceof Blob?saved.blob:null};
}
export async function forgetCustomModel(){
 if(isAndroid())return forgetRememberedAndroidModel();
 await request('readwrite',store=>store.delete('current'));
}
export async function clearRememberedCustomModelFile(){
 if(isAndroid())return clearRememberedAndroidModelFile();
 const saved=await request<{config:CustomModel;blob:Blob|null}|undefined>('readonly',store=>store.get('current'));
 if(saved)await request('readwrite',store=>store.put({config:saved.config,blob:null},'current'));
}
