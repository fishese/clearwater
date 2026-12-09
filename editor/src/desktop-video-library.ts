import {parseRecipe} from './core/engine';
import type {Recipe} from './core/types';
import type {DesktopVideoSource} from './desktop-video-io';

export type DesktopVideoStatus='ready'|'missing'|'changed';
export interface DesktopVideoRecord {
  id:string;
  name:string;
  size:number;
  lastModified:number;
  addedAt:number;
  status:DesktopVideoStatus;
  recipe?:unknown;
  thumbnail?:string;
}
export type DesktopVideoOpen={status:'ready';source:DesktopVideoSource}|{status:'missing'|'changed'};

export function desktopVideoItem(record:DesktopVideoRecord){
  const {id,name,size,lastModified,addedAt,status,thumbnail}=record;
  let recipe:Recipe|undefined;
  let desktopRecipeError:{raw:unknown}|undefined;
  if(record.recipe!==undefined){
    try{recipe=parseRecipe(record.recipe);}
    catch{desktopRecipeError={raw:record.recipe};}
  }
  return {id,file:{name,size,lastModified,type:/\.mov$/i.test(name)?'video/quicktime':'video/mp4'},addedAt,desktopVideoStatus:status,recipe,desktopRecipeError,thumbnail,past:[] as Recipe[],future:[] as Recipe[]};
}

export type DesktopVideoItem=ReturnType<typeof desktopVideoItem>&{
  url?:never;
  cameraCapture?:never;
  nativeCapture?:never;
  sourceUri?:never;
  previewFile?:never;
};
