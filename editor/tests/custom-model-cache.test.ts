import {afterEach,expect,it,vi} from 'vitest';
import type {CustomModel} from '../src/core/types';

const create=vi.hoisted(()=>vi.fn());
vi.mock('onnxruntime-web/wasm',()=>({
 env:{wasm:{}},
 InferenceSession:{create},
 Tensor:class {},
}));

async function loadFreshWorker(){
 vi.resetModules();
 const {loadCustomModel}=await import('../src/models');
 return loadCustomModel;
}

function mockCompatibleSession(){
 const dims=[1,3,256,256];
 const metadata={isTensor:true,type:'float32',shape:dims};
 create.mockResolvedValue({
  inputNames:['input'],outputNames:['output'],
  inputMetadata:[metadata],outputMetadata:[metadata],
  run:async()=>({output:{dims,type:'float32',data:new Float32Array(3*256*256),dispose:vi.fn()}}),
  release:vi.fn(),
 });
}

const options={permission:true,inputRange:'unit',outputRange:'signed'} as const;

afterEach(()=>{
 vi.restoreAllMocks();
 create.mockReset();
});

it('reuses the digest of a validated blob when the model name changes',async()=>{
 mockCompatibleSession();
 const load=await loadFreshWorker();
 const digest=vi.spyOn(crypto.subtle,'digest');
 const blob=new Blob(['valid model']);
 const read=vi.spyOn(blob,'arrayBuffer');

 const original=await load({...options,blob});
 const renamed={...original,name:'New name'};
 expect(await load({...options,blob,name:renamed.name,expectedConfig:renamed})).toEqual(renamed);
 expect(digest).toHaveBeenCalledTimes(1);
 expect(read).toHaveBeenCalledTimes(1);
 expect(create).toHaveBeenCalledTimes(1);

 const replacement=new Blob(['bad content']);
 expect(replacement.size).toBe(blob.size);
 await expect(load({...options,blob:replacement,expectedConfig:renamed})).rejects.toThrow('missing or damaged');
 expect(digest).toHaveBeenCalledTimes(2);
 expect(create).toHaveBeenCalledTimes(1);
});

it('skips a second worker digest while still checking the model contract',async()=>{
 mockCompatibleSession();
 const blob=new Blob(['another valid model']);
 const firstLoad=await loadFreshWorker();
 const config=await firstLoad({...options,blob});
 const nextLoad=await loadFreshWorker();
 const digest=vi.spyOn(crypto.subtle,'digest');
 const payload={...options,blob,expectedConfig:config,validatedSha256:config.sha256};

 expect(await nextLoad(payload)).toEqual(config);
 expect(digest).not.toHaveBeenCalled();
 expect(create).toHaveBeenCalledTimes(2);

 const badConfig:CustomModel={...config,sha256:'f'.repeat(64)};
 await expect(nextLoad({...payload,blob:new Blob(['different']),expectedConfig:badConfig})).rejects.toThrow('missing or damaged');
 expect(digest).toHaveBeenCalledTimes(1);

 const thirdLoad=await loadFreshWorker();
 const release=vi.fn();
 create.mockResolvedValueOnce({inputNames:[],outputNames:[],release});
 await expect(thirdLoad(payload)).rejects.toThrow('exactly one image input');
 expect(release).toHaveBeenCalledOnce();
});
