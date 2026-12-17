import {useRef,type RefObject} from 'react';
import type {Recipe} from './core/types';

// Coalesce edits while a render is in flight. Never drain work from an older media selection.
export function usePreviewWorker(worker:RefObject<Worker|null>,generation:RefObject<number>){
  const previewRenderQueue=useRef<{inFlight:number|null;pending:{type:'render';gen:number;request:number;recipe:Recipe;time:number}|null}>({inFlight:null,pending:null});
  function clearPreviewRenderQueue(){
    const queue=previewRenderQueue.current;
    queue.inFlight=null;queue.pending=null;
  }
  function drainPreviewRenderQueue(){
    const queue=previewRenderQueue.current;
    if(queue.inFlight!==null)return;
    const job=queue.pending;queue.pending=null;
    if(!job||job.gen!==generation.current)return;
    const target=worker.current;if(!target)return;
    queue.inFlight=job.request;target.postMessage(job);
  }
  function finishPreviewRender(requestId:number){
    const queue=previewRenderQueue.current;
    if(queue.inFlight===requestId){queue.inFlight=null;drainPreviewRenderQueue();}
  }
  return {previewRenderQueue,clearPreviewRenderQueue,drainPreviewRenderQueue,finishPreviewRender};
}
