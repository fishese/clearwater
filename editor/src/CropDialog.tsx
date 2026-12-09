import {useEffect,useRef,useState,type PointerEvent as ReactPointerEvent,type KeyboardEvent as ReactKeyboardEvent} from 'react';
import {cropBounds,FULL_CROP} from './core/crop';
import type {PhotoCrop} from './core/types';
import {t} from './i18n';

type Corner='nw'|'ne'|'sw'|'se';
type AspectPreset='free'|'original'|'4:3'|'3:2'|'16:9'|'1:1';
type Drag={id:number;kind:Corner|'move';x:number;y:number;initial:PhotoCrop};
const clamp=(value:number,min:number,max:number)=>Math.min(max,Math.max(min,value));

function centeredPresetCrop(targetRatio:number,srcW:number,srcH:number):PhotoCrop{
 const normRatio=targetRatio*(srcH/srcW);
 if(normRatio>=1){
  const width=1;
  const height=clamp(1/normRatio,.01,1);
  return {x:0,y:(1-height)/2,width,height};
 }
 const height=1;
 const width=clamp(normRatio,.01,1);
 return {x:(1-width)/2,y:0,width,height};
}

function adjusted(start:PhotoCrop,kind:Corner|'move',dx:number,dy:number,lockedNormRatio:number|null):PhotoCrop {
 const min=.01;
 if(kind==='move')return {...start,x:clamp(start.x+dx,0,1-start.width),y:clamp(start.y+dy,0,1-start.height)};
 if(lockedNormRatio===null){
  let left=start.x,top=start.y,right=start.x+start.width,bottom=start.y+start.height;
  if(kind.includes('w'))left=clamp(left+dx,0,right-min);else right=clamp(right+dx,left+min,1);
  if(kind.includes('n'))top=clamp(top+dy,0,bottom-min);else bottom=clamp(bottom+dy,top+min,1);
  return {x:left,y:top,width:right-left,height:bottom-top};
 }
 const anchorX=kind.includes('w')?start.x+start.width:start.x;
 const anchorY=kind.includes('n')?start.y+start.height:start.y;
 const maxW=kind.includes('w')?anchorX:1-anchorX;
 const maxH=kind.includes('n')?anchorY:1-anchorY;
 const maxWidth=Math.min(maxW,maxH*lockedNormRatio);
 const minWidth=Math.min(maxWidth,Math.max(min,min*lockedNormRatio));
 const rawW=kind.includes('w')?start.width-dx:start.width+dx;
 const rawH=kind.includes('n')?start.height-dy:start.height+dy;
 const desiredW=dy===0?rawW:dx===0?rawH*lockedNormRatio:(Math.abs(dx)>=Math.abs(dy*lockedNormRatio)?rawW:rawH*lockedNormRatio);
 const width=clamp(desiredW,minWidth,maxWidth);
 const height=width/lockedNormRatio;
 const x=clamp(kind.includes('w')?anchorX-width:anchorX,0,1-width);
 const y=clamp(kind.includes('n')?anchorY-height:anchorY,0,1-height);
 return {x,y,width,height};
}

export default function CropDialog({canvas,initial,sourceWidth,sourceHeight,onApply,onClose}:{canvas:HTMLCanvasElement;initial?:PhotoCrop;sourceWidth?:number;sourceHeight?:number;onApply:(crop:PhotoCrop)=>void;onClose:()=>void}){
 const srcW=Math.max(1,Math.round(sourceWidth??canvas.width));
 const srcH=Math.max(1,Math.round(sourceHeight??canvas.height));
 const [crop,setCrop]=useState<PhotoCrop>(()=>({...initial??FULL_CROP}));
 const [preset,setPreset]=useState<AspectPreset>('free');
 const surface=useRef<HTMLDivElement>(null),preview=useRef<HTMLCanvasElement>(null),dialog=useRef<HTMLDivElement>(null),drag=useRef<Drag|null>(null);

 const presets:ReadonlyArray<{id:AspectPreset;label:string;ratio:number|null}>=[
  {id:'free',label:t('Free'),ratio:null},
  {id:'original',label:t('Original'),ratio:srcW/srcH},
  {id:'4:3',label:'4:3',ratio:4/3},
  {id:'3:2',label:'3:2',ratio:3/2},
  {id:'16:9',label:'16:9',ratio:16/9},
  {id:'1:1',label:'1:1',ratio:1},
 ];
 const activeRatio=presets.find(item=>item.id===preset)?.ratio??null;
 const lockedNormRatio=activeRatio===null?null:activeRatio*(srcH/srcW);
 const dims=cropBounds(crop,srcW,srcH);

 useEffect(()=>{const c=preview.current;if(!c)return;c.width=canvas.width;c.height=canvas.height;c.getContext('2d')?.drawImage(canvas,0,0);const opener=document.activeElement as HTMLElement|null;dialog.current?.focus();return()=>{c.width=1;c.height=1;queueMicrotask(()=>opener?.focus());};},[canvas]);
 const pointerDown=(event:ReactPointerEvent<HTMLDivElement>)=>{
  if(!event.isPrimary||(event.pointerType!=='touch'&&event.button!==0))return;
  const target=event.target as HTMLElement,kind=(target.closest('[data-crop-handle]')?.getAttribute('data-crop-handle') as Corner|null)??'move';
  drag.current={id:event.pointerId,kind,x:event.clientX,y:event.clientY,initial:crop};
  try{event.currentTarget.setPointerCapture(event.pointerId);}catch{/* Synthetic pointers may not be capturable. */}
  event.preventDefault();
 };
 const pointerMove=(event:ReactPointerEvent<HTMLDivElement>)=>{const active=drag.current,rect=surface.current?.getBoundingClientRect();if(!active||!rect||active.id!==event.pointerId||!rect.width||!rect.height)return;setCrop(adjusted(active.initial,active.kind,(event.clientX-active.x)/rect.width,(event.clientY-active.y)/rect.height,lockedNormRatio));};
 const finish=(event:ReactPointerEvent<HTMLDivElement>,cancel=false)=>{const active=drag.current;if(!active||active.id!==event.pointerId)return;if(cancel)setCrop(active.initial);drag.current=null;try{if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);}catch{/* Already released. */}};
 const handleKey=(event:ReactKeyboardEvent<HTMLButtonElement>,corner:Corner)=>{const step=event.shiftKey?.1:.01;const delta:Record<string,[number,number]>={ArrowLeft:[-step,0],ArrowRight:[step,0],ArrowUp:[0,-step],ArrowDown:[0,step]};if(!delta[event.key])return;event.preventDefault();const [dx,dy]=delta[event.key];setCrop(current=>adjusted(current,corner,dx,dy,lockedNormRatio));};
 const selectPreset=(next:AspectPreset,ratio:number|null)=>{
  setPreset(next);
  if(ratio!==null)setCrop(centeredPresetCrop(ratio,srcW,srcH));
 };

 return <div className="modal-shade crop-shade"><div className="export-dialog crop-dialog" ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="crop-title" onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();onClose();return;}if(event.key!=='Tab')return;const entries=Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled),[tabindex="0"]'));const first=entries[0],last=entries.at(-1);if(!first||!last)return;if(event.shiftKey&&(document.activeElement===first||document.activeElement===event.currentTarget)){event.preventDefault();last.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}}}>
  <h2 id="crop-title">{t('Crop photo')}</h2><p>{t('Drag the corners to crop, or drag inside to move the selection.')}</p>
  <div className="crop-presets" role="group" aria-label={t('Aspect ratio')}>
   {presets.map(item=><button type="button" key={item.id} className={preset===item.id?'active':undefined} aria-pressed={preset===item.id} onClick={()=>selectPreset(item.id,item.ratio)}>{item.label}</button>)}
  </div>
  <div ref={surface} className="crop-surface" style={{width:`min(100%, ${50*canvas.width/canvas.height}dvh)`,aspectRatio:`${canvas.width} / ${canvas.height}`}} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={event=>finish(event)} onPointerCancel={event=>finish(event,true)} onLostPointerCapture={event=>finish(event,true)}>
   <canvas ref={preview} aria-hidden="true"/>
   <div className="crop-selection" style={{left:`${crop.x*100}%`,top:`${crop.y*100}%`,width:`${crop.width*100}%`,height:`${crop.height*100}%`}}>
    {(['nw','ne','sw','se'] as const).map(corner=><button type="button" key={corner} className={`crop-handle crop-${corner}`} data-crop-handle={corner} aria-label={t({nw:'Top left crop handle',ne:'Top right crop handle',sw:'Bottom left crop handle',se:'Bottom right crop handle'}[corner])} onKeyDown={event=>handleKey(event,corner)}/>) }
   </div>
  </div>
  <p className="crop-dimensions">{dims.width} × {dims.height} · {(dims.width*dims.height/1e6).toFixed(1)} MP</p>
  <p>{t('Crop is non-destructive and can be changed or undone.')}</p>
  <div className="crop-actions"><button type="button" className="button secondary" onClick={()=>{setPreset('free');setCrop({...FULL_CROP});}}>{t('Reset crop')}</button><button type="button" className="button secondary" onClick={onClose}>{t('Cancel')}</button><button type="button" className="button primary" onClick={()=>onApply(crop)}>{t('Apply crop')}</button></div>
 </div></div>;
}
