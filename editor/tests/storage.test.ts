import {afterEach,describe,expect,it,vi} from 'vitest';
import {savePhoto,saveSharedPhoto,type StoredPhoto} from '../src/storage';

function memoryIndexedDB(){
 const stores=new Map<string,Map<string,unknown>>();
 const factory={open:()=>{
  const request:any={};const db:any={close(){},objectStoreNames:{contains:()=>true},transaction(names:string|string[]){
   const tx:any={oncomplete:null,onerror:null,onabort:null,objectStore(name:string){
    let rows=stores.get(name);if(!rows){rows=new Map();stores.set(name,rows);}
    return {
     get(id:string){const result:any={onsuccess:null,onerror:null};queueMicrotask(()=>{result.result=rows!.get(id);result.onsuccess?.();});return result;},
     getKey(id:string){const result:any={onsuccess:null};queueMicrotask(()=>{result.result=rows!.has(id)?id:undefined;result.onsuccess?.();tx.oncomplete?.();});return result;},
     add(value:any){if(rows!.has(value.id))throw new Error('Duplicate id');rows!.set(value.id,value);},
     put(value:any){rows!.set(value.id,value);queueMicrotask(()=>tx.oncomplete?.());},
     delete(id:string){rows!.delete(id);queueMicrotask(()=>tx.oncomplete?.());}
    };
   }};
   return tx;
  }};
  queueMicrotask(()=>{request.result=db;request.onsuccess?.();});return request;
 }};
 return {factory:factory as unknown as IDBFactory,stores};
}

afterEach(()=>vi.unstubAllGlobals());

describe('photo source persistence',()=>{
 it('keeps the first valid imported bytes across recipe writes and rejects empty replacements',async()=>{
  const {factory,stores}=memoryIndexedDB();vi.stubGlobal('indexedDB',factory);
  const original=new File(['original-camera-roll-bytes'],'imported.jpg',{type:'image/jpeg'});
  const photo:StoredPhoto={id:'imported-photo',file:original,addedAt:1};
  await savePhoto(photo);
  const firstRow=stores.get('photos')?.get(photo.id);
  await savePhoto({...photo,file:new File(['different-bytes'],'imported.jpg',{type:'image/jpeg'}),recipe:{version:1} as any});
  await savePhoto({...photo,file:new File([],'imported.jpg',{type:'image/jpeg'}),recipe:{version:2} as any});
  const saved=stores.get('photos')?.get(photo.id) as StoredPhoto;
  const metadata=stores.get('photo-metadata')?.get(photo.id) as StoredPhoto;
  expect(saved).toBe(firstRow);
  expect(await saved.file.text()).toBe('original-camera-roll-bytes');
  expect(metadata.recipe?.version).toBe(2);
 });
 it('keeps a share retry from replacing persisted media or its edits',async()=>{
  const {factory,stores}=memoryIndexedDB();vi.stubGlobal('indexedDB',factory);
  const original:StoredPhoto={id:'ios-share:shared:example',file:new File(['source'],'imported.jpg',{type:'image/jpeg'}),addedAt:1};
  await expect(saveSharedPhoto(original)).resolves.toBe(true);
  const edited={...original,recipe:{version:1} as StoredPhoto['recipe']};
  await savePhoto(edited);
  const replacement={...original,file:new File(['retry'],'imported.jpg',{type:'image/jpeg'}),addedAt:2};
  await expect(saveSharedPhoto(replacement)).resolves.toBe(false);
  expect(stores.get('photos')?.get(original.id)).toBe(original);
  expect(stores.get('photo-metadata')?.get(original.id)).toMatchObject({recipe:edited.recipe,addedAt:1});
 });
});
