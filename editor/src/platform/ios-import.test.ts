import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {readIOSSharedFile,receiveIOSShares,type IOSShare} from './ios-import';

const bridge=vi.hoisted(()=>({listShares:vi.fn(),acknowledgeShare:vi.fn(),addListener:vi.fn(),remove:vi.fn()}));
vi.mock('@capacitor/core',()=>({Capacitor:{convertFileSrc:(url:string)=>url},registerPlugin:()=>bridge}));

const photo:IOSShare={id:'49EFF80C-388B-4A94-A295-BB5789148899',inbox:'shared',name:'dive.heic',url:'file:///ShareInbox/dive.heic',type:'image/heic',bytes:3,addedAt:1};
const movie:IOSShare={id:'9A483837-BA73-422A-8C2F-F670A7A41EB6',inbox:'local',name:'dive.mov',url:'file:///ClearWaterShareInbox/dive.mov',type:'video/quicktime',bytes:3,addedAt:2};
let foreground:()=>void;

beforeEach(()=>{
  vi.resetAllMocks();
  bridge.addListener.mockImplementation(async(_name:string,listener:()=>void)=>{
    foreground=listener;
    return {remove:bridge.remove};
  });
  bridge.acknowledgeShare.mockResolvedValue(undefined);
});
afterEach(()=>vi.unstubAllGlobals());

describe('iOS incoming shares',()=>{
  it('finds a cold inbox item and drains later foreground items as they arrive',async()=>{
    bridge.listShares.mockResolvedValueOnce({shares:[photo],documentImportFailed:false})
      .mockResolvedValueOnce({shares:[movie],documentImportFailed:false});
    const save=vi.fn().mockResolvedValue(true),onError=vi.fn(),initialComplete=vi.fn();
    const watcher=receiveIOSShares(save,onError,initialComplete);
    await vi.waitFor(()=>expect(initialComplete).toHaveBeenCalledOnce());
    expect(save).toHaveBeenNthCalledWith(1,photo,expect.any(AbortSignal));
    expect(bridge.acknowledgeShare).toHaveBeenNthCalledWith(1,{id:photo.id,inbox:'shared'});

    foreground();
    await vi.waitFor(()=>expect(bridge.acknowledgeShare).toHaveBeenNthCalledWith(2,{id:movie.id,inbox:'local'}));
    expect(save).toHaveBeenNthCalledWith(2,movie,expect.any(AbortSignal));
    expect(initialComplete).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    watcher.dispose();
    await vi.waitFor(()=>expect(bridge.remove).toHaveBeenCalledOnce());
  });

  it('waits for persistence before acknowledging and retries a failed item when foregrounded',async()=>{
    bridge.listShares.mockResolvedValue({shares:[photo],documentImportFailed:false});
    let failWrite:(error:Error)=>void=()=>{};
    const save=vi.fn().mockImplementationOnce(()=>new Promise<boolean>((_,reject)=>{failWrite=reject;})).mockResolvedValue(true);
    const onError=vi.fn(),initialComplete=vi.fn();
    const watcher=receiveIOSShares(save,onError,initialComplete);
    await vi.waitFor(()=>expect(save).toHaveBeenCalledOnce());
    expect(bridge.acknowledgeShare).not.toHaveBeenCalled();
    failWrite(new Error('Storage full'));
    await vi.waitFor(()=>expect(initialComplete).toHaveBeenCalledOnce());
    expect(onError).toHaveBeenCalledOnce();
    expect(bridge.acknowledgeShare).not.toHaveBeenCalled();

    foreground();
    await vi.waitFor(()=>expect(bridge.acknowledgeShare).toHaveBeenCalledExactlyOnceWith({id:photo.id,inbox:'shared'}));
    watcher.dispose();
  });

  it('checks a range response before passing original video bytes and filename to the editor',async()=>{
    const fetchFile=vi.fn().mockResolvedValueOnce(new Response('abc',{status:206,headers:{'Content-Range':'bytes 0-2/3'}}))
      .mockResolvedValueOnce(new Response('ab',{status:206,headers:{'Content-Range':'bytes 0-1/3'}}));
    vi.stubGlobal('fetch',fetchFile);
    const {signal}=new AbortController();
    const original=await readIOSSharedFile(movie,signal);
    expect(fetchFile).toHaveBeenCalledExactlyOnceWith(movie.url,{signal,headers:{Range:'bytes=0-2'}});
    expect(original).toMatchObject({name:movie.name,type:movie.type,lastModified:movie.addedAt});
    expect(await original.text()).toBe('abc');
    await expect(readIOSSharedFile(movie,signal)).rejects.toThrow('Could not read the requested range');
  });
});
