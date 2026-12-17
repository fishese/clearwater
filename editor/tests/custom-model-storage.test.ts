import {afterEach,describe,expect,it,vi} from 'vitest';
import type {CustomModel} from '../src/core/types';
import * as nativeModule from '../src/native';
import {
 clearRememberedCustomModelFile,
 customModelKey,
 deleteSavedCustomModel,
 forgetCustomModel,
 listSavedCustomModels,
 loadRememberedCustomModel,
 loadSavedCustomModelBlob,
 rememberCustomModel,
 renameSavedCustomModel,
 saveCustomModelToLibrary,
} from '../src/custom-model-storage';

function sha(hexChar:string):string{
 return hexChar.repeat(64);
}

function makeConfig(index:number,overrides:Partial<CustomModel>={}):CustomModel{
 const hex='0123456789abcdef'[index%16];
 return {
  sha256:sha(hex),
  name:`Model ${index}`,
  inputRange:'unit',
  outputRange:'unit',
  ...overrides,
 };
}

function memoryModelIndexedDB(options:{
 initialVersion?:number;
 initialStores?:Record<string,Array<[string,unknown]>>;
 blocked?:boolean;
 throwOnTransaction?:Error;
}={}){
 const stores=new Map<string,Map<string,unknown>>();
 const keyPaths=new Map<string,string|undefined>();
 for(const [storeName,entries] of Object.entries(options.initialStores??{})){
  stores.set(storeName,new Map(entries));
  if(storeName==='models'||storeName==='model-metadata')keyPaths.set(storeName,'id');
 }
 let currentVersion=options.initialVersion??0;
 let closeCount=0;
 let openCount=0;
 const valueReads:string[]=[];

 const factory={
  open(_name:string,version?:number){
   openCount++;
   const request:any={result:null,error:null,onupgradeneeded:null,onsuccess:null,onerror:null,onblocked:null};
   queueMicrotask(()=>{
    if(options.blocked){
     request.onblocked?.();
     return;
    }
    const targetVersion=version??1;
    const db:any={
     close(){closeCount++;},
     objectStoreNames:{contains:(name:string)=>stores.has(name)},
     createObjectStore(name:string,opts?:{keyPath?:string}){
      if(!stores.has(name))stores.set(name,new Map());
      keyPaths.set(name,opts?.keyPath);
      return request.transaction?.objectStore(name);
     },
     transaction(names?:string|string[]){
      if(names&&options.throwOnTransaction)throw options.throwOnTransaction;
      const allowed=names&&new Set(Array.isArray(names)?names:[names]);
      let aborted=false;
      let pending=0;
      let scheduledComplete=false;
      const tx:any={
       oncomplete:null,
       onerror:null,
       onabort:null,
       error:null,
       abort(){
        if(aborted)return;
        aborted=true;
        tx.error=new DOMException('Transaction aborted','AbortError');
        queueMicrotask(()=>tx.onabort?.());
       },
       objectStore(name:string){
        if(allowed&&!allowed.has(name))throw new DOMException(`Store ${name} not in transaction`,'NotFoundError');
        const map=stores.get(name);
        if(!map)throw new DOMException(`Store ${name} missing`,'NotFoundError');
        const keyPath=keyPaths.get(name);
        const schedule=(fn:()=>any,req:any={result:undefined,error:null,onsuccess:null,onerror:null})=>{
         pending++;
         queueMicrotask(()=>{
          pending--;
          if(aborted)return;
          try{
           req.result=fn();
           req.onsuccess?.();
          }catch(error){
           req.error=error;
           tx.error=error;
           req.onerror?.();
           tx.onerror?.();
           return;
          }
          if(!aborted&&pending===0&&!scheduledComplete){
           scheduledComplete=true;
           queueMicrotask(()=>{if(!aborted&&pending===0)tx.oncomplete?.();});
          }
         });
         return req;
        };
        return {
         get:(key:string)=>schedule(()=>{valueReads.push(name);return map.get(key);}),
         getAll:()=>schedule(()=>{valueReads.push(name);return Array.from(map.values());}),
         getAllKeys:()=>schedule(()=>Array.from(map.keys())),
         count:()=>schedule(()=>map.size),
         openCursor:()=>{
          const values=map.values();
          const next=()=>{
           const value=values.next();
           if(value.done)return null;
           valueReads.push(name);
           return {value:value.value,continue:()=>schedule(next,cursor)};
          };
          const cursor=schedule(next);
          return cursor;
         },
         put:(value:any,explicitKey?:string)=>schedule(()=>{
          const key=keyPath?value[keyPath]:explicitKey;
          map.set(key,value);
          return key;
         }),
         delete:(key:string)=>schedule(()=>{
          map.delete(key);
          return undefined;
         }),
        };
       },
      };
      return tx;
     },
    };
    request.result=db;
    if(targetVersion>currentVersion){
     currentVersion=targetVersion;
     const hasModels=stores.has('models');
     request.transaction=db.transaction();
     request.transaction.oncomplete=()=>request.onsuccess?.();
     request.onupgradeneeded?.();
     if(hasModels)return;
    }
    request.onsuccess?.();
   });
   return request;
  },
 };

 return {
  factory:factory as unknown as IDBFactory,
  stores,
  valueReads,
  getCloseCount:()=>closeCount,
  getOpenCount:()=>openCount,
  getVersion:()=>currentVersion,
 };
}

afterEach(()=>{
 vi.unstubAllGlobals();
 vi.restoreAllMocks();
});

describe('custom model library storage',()=>{
 it('saves multiple models, lists sorted newest-first without blobs, and loads blobs by id',async()=>{
  const {factory,valueReads}=memoryModelIndexedDB();
  vi.stubGlobal('indexedDB',factory);
  vi.spyOn(nativeModule,'isAndroid').mockReturnValue(false);
  let now=1000;
  vi.spyOn(Date,'now').mockImplementation(()=>{now+=100;return now;});

  const c1=makeConfig(1,{name:'  First Model  '});
  const c2=makeConfig(2,{inputRange:'signed',outputRange:'unit'});
  const c3=makeConfig(3,{inputRange:'unit',outputRange:'signed'});
  const b1=new Blob(['first-bytes']);
  const b2=new Blob(['second-bytes-longer']);
  const b3=new Blob(['third']);

  const s1=await saveCustomModelToLibrary(b1,c1);
  const s2=await saveCustomModelToLibrary(b2,c2);
  const s3=await saveCustomModelToLibrary(b3,c3);

  expect(s1.config.name).toBe('First Model');
  expect(s1.id).toBe(customModelKey(c1));
  expect(s2.id).toBe(`${c2.sha256}:signed:unit`);
  expect(s1.size).toBe(b1.size);

  const list=await listSavedCustomModels();
  expect(valueReads).toEqual(['model-metadata']);
  expect(list).toHaveLength(3);
  expect(list.map(m=>m.id)).toEqual([s3.id,s2.id,s1.id]);
  for(const item of list){
   expect('blob' in item).toBe(false);
  }

  const loaded=await loadSavedCustomModelBlob(s2.id);
  expect(loaded?.config).toEqual(c2);
  expect(await loaded?.blob?.text()).toBe('second-bytes-longer');
  expect(await loadSavedCustomModelBlob('missing-id')).toBeNull();
 });

 it('renames a saved model and validates the name',async()=>{
  const {factory,valueReads}=memoryModelIndexedDB();
  vi.stubGlobal('indexedDB',factory);
  vi.spyOn(nativeModule,'isAndroid').mockReturnValue(false);

  const cfg=makeConfig(4,{name:'Original Name'});
  const saved=await saveCustomModelToLibrary(new Blob(['onnx']),cfg);

  const renamed=await renameSavedCustomModel(saved.id,'  Deep Reef v2  ');
  expect(renamed.config.name).toBe('Deep Reef v2');

  const listed=await listSavedCustomModels();
  expect(listed[0].config.name).toBe('Deep Reef v2');
  expect(valueReads).toEqual(['model-metadata','model-metadata']);
  const loaded=await loadSavedCustomModelBlob(saved.id);
  expect(loaded?.config.name).toBe('Deep Reef v2');
  expect(await loaded?.blob?.text()).toBe('onnx');

  await expect(renameSavedCustomModel(saved.id,'   ')).rejects.toThrow();
  await expect(renameSavedCustomModel(saved.id,'x'.repeat(256))).rejects.toThrow();
 });

 it('deletes a saved model, removes matching legacy current entry, and forgets Android backup when empty',async()=>{
  const c1=makeConfig(1);
  const c2=makeConfig(2);
  const id1=customModelKey(c1);
  const id2=customModelKey(c2);
  const {factory,stores}=memoryModelIndexedDB({
   initialVersion:1,
   initialStores:{model:[['current',{config:c1,blob:new Blob(['legacy'])}]]},
  });
  vi.stubGlobal('indexedDB',factory);
  vi.spyOn(nativeModule,'isAndroid').mockReturnValue(true);
  vi.spyOn(nativeModule,'readRememberedAndroidModel').mockResolvedValue(null);
  vi.spyOn(nativeModule,'saveRememberedAndroidModel').mockResolvedValue();
  const forgetSpy=vi.spyOn(nativeModule,'forgetRememberedAndroidModel').mockResolvedValue();

  await saveCustomModelToLibrary(new Blob(['one']),c1);
  await saveCustomModelToLibrary(new Blob(['two']),c2);
  expect(stores.get('model')?.has('current')).toBe(true);

  await deleteSavedCustomModel(id1);
  expect(stores.get('model')?.has('current')).toBe(false);
  expect(forgetSpy).not.toHaveBeenCalled();

  await deleteSavedCustomModel(id2);
  expect(await listSavedCustomModels()).toEqual([]);
  expect(forgetSpy).toHaveBeenCalledTimes(1);
 });

 it('enforces the 10-model cap for new entries while allowing updates to an existing entry',async()=>{
  const {factory}=memoryModelIndexedDB();
  vi.stubGlobal('indexedDB',factory);
  vi.spyOn(nativeModule,'isAndroid').mockReturnValue(false);

  const configs:CustomModel[]=[];
  for(let i=0;i<10;i++){
   const cfg=makeConfig(i);
   configs.push(cfg);
   await saveCustomModelToLibrary(new Blob([`model-${i}`]),cfg);
  }
  expect(await listSavedCustomModels()).toHaveLength(10);

  const eleventh=makeConfig(10,{sha256:'f'.repeat(63)+'0'});
  await expect(saveCustomModelToLibrary(new Blob(['eleven']),eleventh)).rejects.toThrow(
   'You can save up to 10 custom models. Remove one in Settings first.',
  );

  // Re-saving an existing key (same sha256 + inputRange + outputRange) succeeds.
  const updated=await saveCustomModelToLibrary(new Blob(['updated-bytes']),{...configs[0],name:'Updated 0'});
  expect(updated.config.name).toBe('Updated 0');
  expect(await listSavedCustomModels()).toHaveLength(10);
 });

 it('migrates a valid legacy current model into the models store when models is empty',async()=>{
  const legacyConfig=makeConfig(7,{name:'Legacy Reef Model'});
  const legacyBlob=new Blob(['legacy-onnx-bytes']);
  const {factory,stores,getVersion}=memoryModelIndexedDB({
   initialVersion:1,
   initialStores:{model:[['current',{config:legacyConfig,blob:legacyBlob}]]},
  });
  vi.stubGlobal('indexedDB',factory);
  vi.spyOn(nativeModule,'isAndroid').mockReturnValue(false);

  const models=await listSavedCustomModels();
  expect(getVersion()).toBe(3);
  expect(models).toHaveLength(1);
  expect(models[0].id).toBe(customModelKey(legacyConfig));
  expect(models[0].config).toEqual(legacyConfig);
  expect(models[0].size).toBe(legacyBlob.size);
  expect(stores.get('models')?.has(models[0].id)).toBe(true);

  const loaded=await loadSavedCustomModelBlob(models[0].id);
  expect(await loaded?.blob?.text()).toBe('legacy-onnx-bytes');
 });

 it('backfills metadata from version 2 records once and keeps the saved blobs',async()=>{
  const config=makeConfig(7);
  const id=customModelKey(config);
  const blob=new Blob(['version-two']);
  const {factory,valueReads}=memoryModelIndexedDB({
   initialVersion:2,
   initialStores:{model:[],models:[[id,{id,config,blob,savedAt:12}]]},
  });
  vi.stubGlobal('indexedDB',factory);

  const metadata={id,config,size:blob.size,savedAt:12};
  expect(await listSavedCustomModels()).toEqual([metadata]);
  expect(valueReads).toEqual(['models','model-metadata']);
  valueReads.length=0;
  expect(await listSavedCustomModels()).toEqual([metadata]);
  expect(valueReads).toEqual(['model-metadata']);
  expect(await loadSavedCustomModelBlob(id)).toEqual({config,blob});
 });

 it('migrates from Android remembered storage when legacy IDB current is absent',async()=>{
  const androidConfig=makeConfig(8,{name:'Android Migrated'});
  const androidBlob=new Blob(['android-bytes']);
  const {factory}=memoryModelIndexedDB({initialVersion:1,initialStores:{model:[]}});
  vi.stubGlobal('indexedDB',factory);
  vi.spyOn(nativeModule,'isAndroid').mockReturnValue(true);
  vi.spyOn(nativeModule,'readRememberedAndroidModel').mockResolvedValue({config:androidConfig,blob:androidBlob});

  const models=await listSavedCustomModels();
  expect(models).toHaveLength(1);
  expect(models[0].config).toEqual(androidConfig);
  const loaded=await loadSavedCustomModelBlob(models[0].id);
  expect(await loaded?.blob?.text()).toBe('android-bytes');
 });

 it('keeps legacy exports working and handles blocked or synchronous transaction errors cleanly',async()=>{
  const {factory}=memoryModelIndexedDB();
  vi.stubGlobal('indexedDB',factory);
  vi.spyOn(nativeModule,'isAndroid').mockReturnValue(false);

  const cfg=makeConfig(9,{name:'Legacy Export Model'});
  await rememberCustomModel(new Blob(['legacy-remember']),cfg);
  const loaded=await loadRememberedCustomModel();
  expect(loaded?.config).toEqual(cfg);
  expect(await loaded?.blob?.text()).toBe('legacy-remember');

  await clearRememberedCustomModelFile();
  const cleared=await loadRememberedCustomModel();
  expect(cleared?.config).toEqual(cfg);
  expect(cleared?.blob).toBeNull();

  await forgetCustomModel();
  expect(await loadRememberedCustomModel()).toBeNull();

  const blockedDb=memoryModelIndexedDB({blocked:true});
  vi.stubGlobal('indexedDB',blockedDb.factory);
  await expect(listSavedCustomModels()).rejects.toThrow('Saved custom model storage is busy in another tab.');

  const txErrorDb=memoryModelIndexedDB({throwOnTransaction:new Error('Tx failed')});
  vi.stubGlobal('indexedDB',txErrorDb.factory);
  await expect(listSavedCustomModels()).rejects.toThrow('Tx failed');
  expect(txErrorDb.getCloseCount()).toBe(1);
 });
});
