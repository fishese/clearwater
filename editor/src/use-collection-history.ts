import type {Dispatch,RefObject,SetStateAction} from 'react';
import type {StoredPhoto} from './storage';
import type {Recipe} from './core/types';
import {invalidatePhotoFinish} from './core/photo-finish';

export interface Photo extends StoredPhoto { url:string; past:Recipe[]; future:Recipe[] }

export function useCollectionHistory(setPhotos:Dispatch<SetStateAction<Photo[]>>, activeRef:RefObject<string|null>,canEdit:boolean){
  function update(fn:(r:Recipe)=>Recipe,record=true,targetId=activeRef.current,transient=false,skipFinishInvalidation=false) {
    setPhotos(all=>all.map(p=>{
      if(p.id!==targetId||!p.recipe)return p;
      const changed=fn(structuredClone(p.recipe)),next=skipFinishInvalidation?changed:invalidatePhotoFinish(p.recipe,changed);
      if(next.engine!==p.recipe.engine)delete next.cameraColour;
      return {...p,recipe:next,past:transient?p.past:record?[...p.past.slice(-59),structuredClone(p.recipe)]:p.past,future:transient?p.future:[]};
    }));
  }
  function checkpoint(targetId=activeRef.current){if(canEdit)setPhotos(all=>all.map(p=>p.id===targetId&&p.recipe?{...p,past:[...p.past.slice(-59),structuredClone(p.recipe)],future:[]}:p));}
  function history(direction:'undo'|'redo') {
    const active=activeRef.current;
    setPhotos(all=>all.map(p=>{
      if(p.id!==active||!p.recipe)return p;
      if(direction==='undo'&&p.past.length)return {...p,recipe:p.past.at(-1),past:p.past.slice(0,-1),future:[structuredClone(p.recipe),...p.future]};
      if(direction==='redo'&&p.future.length)return {...p,recipe:p.future[0],past:[...p.past,structuredClone(p.recipe)],future:p.future.slice(1)};
      return p;
    }));
  }
  return {update,history,checkpoint};
}
