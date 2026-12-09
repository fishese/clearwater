import type {PhotoEnhancement} from './types';
import {DEFAULT_ENHANCEMENT} from './types';
const clamp=(v:number,lo=0,hi=1)=>Math.max(lo,Math.min(hi,v));
const luma=(r:number,g:number,b:number)=>(.2126*r+.7152*g+.0722*b)/255;
const smooth=(lo:number,hi:number,v:number)=>{const x=clamp((v-lo)/(hi-lo));return x*x*(3-2*x);};

/** Analyse the corrected preview, rather than stretching each RGB channel separately. */
export function suggestEnhancement(pixels:Uint8ClampedArray):PhotoEnhancement {
 const histogram=new Uint32Array(256);let count=0;
 for(let i=0;i<pixels.length;i+=4)if(pixels[i+3]>=128){histogram[Math.round(luma(pixels[i],pixels[i+1],pixels[i+2])*255)]++;count++;}
 const percentile=(q:number)=>{let sum=0;const target=Math.max(1,count*q);for(let i=0;i<256;i++){sum+=histogram[i];if(sum>=target)return i/255;}return 1;};
 const low=percentile(.005),high=percentile(.995);
 // A flat patch is not evidence of haze. Avoid amplifying quantisation/noise.
 if(!count||high-low<.12)return {...DEFAULT_ENHANCEMENT};
 const p10=percentile(.10),p25=percentile(.25),p50=percentile(.5),p75=percentile(.75),p90=percentile(.90),p95=percentile(.95);
 const midSpan=p75-p25,bodySpan=p90-p10;
 let darkCount=0;
 for(let i=0;i<64;i++)darkCount+=histogram[i];
 const darkFraction=darkCount/count;
 const black=clamp(low-.015,0,.2);
 const white=clamp(high+.025,.6,1);
 // Real camera photos often have 0.5% specular/shadow outliers even when hazy; use middle 50%/80% spread to gauge veil.
 const spread=midSpan*.65+bodySpan*.35;
 const contrast=Math.round(clamp(85-clamp((spread-.24)/.34)*37,48,85));
 let brightness=0;
 if(p50<.40){
  brightness=Math.round(clamp((.40-p50)/.24*18*(1-smooth(.82,.96,p95)),0,18));
 }else if(p50>.58&&darkFraction<.12){
  const shift=Math.round(clamp((p50-.58)/.24*10,0,10));
  brightness=shift?-shift:0;
 }
 const clarity=Math.round(clamp((44-clamp((midSpan-.16)/.28)*20)*(1-.45*smooth(.35,.75,darkFraction)),18,44));
 const sharpness=Math.round(clamp(30-10*smooth(.35,.75,darkFraction),20,30));
 return {black,white,contrast,clarity,sharpness,brightness};
}

/** Radii in output pixels; preview scales these to preserve the apparent size. */
export function enhancementRadii(width:number,height:number,referenceWidth=width,referenceHeight=height){
 const long=Math.max(referenceWidth,referenceHeight),scale=width/referenceWidth;
 return {clarity:Math.max(1,Math.round(Math.min(96,Math.max(1,long*.009))*scale)),sharpness:Math.max(1,Math.round(Math.min(8,Math.max(1,long*.0008))*scale))};
}

// Separable running sums are linear in pixel count, independent of blur radius.
// Alpha weights prevent transparent pixels from creating dark edge halos.
function boxPass(src:Float32Array,pixels:Uint8ClampedArray,width:number,height:number,radius:number,horizontal:Float32Array,weights:Float32Array,out:Float32Array){
 const initX=Math.min(radius,width-1),initY=Math.min(radius,height-1);
 for(let y=0;y<height;y++){
  const row=y*width;
  let sum=0,weight=0;
  for(let x=0;x<=initX;x++){
   const i=row+x,a=pixels[i*4+3]/255;
   sum+=src[i]*a;weight+=a;
  }
  for(let x=0;x<width;x++){
   const i=row+x;
   horizontal[i]=sum;weights[i]=weight;
   const rem=x-radius;
   if(rem>=0){const ri=row+rem,a=pixels[ri*4+3]/255;sum-=src[ri]*a;weight-=a;}
   const addX=x+radius+1;
   if(addX<width){const ai=row+addX,a=pixels[ai*4+3]/255;sum+=src[ai]*a;weight+=a;}
  }
 }
 for(let x=0;x<width;x++){
  let sum=0,weight=0;
  for(let y=0;y<=initY;y++){
   const i=y*width+x;
   sum+=horizontal[i];weight+=weights[i];
  }
  for(let y=0;y<height;y++){
   const i=y*width+x;
   out[i]=weight>1e-6?sum/weight:src[i];
   const rem=y-radius;
   if(rem>=0){const ri=rem*width+x;sum-=horizontal[ri];weight-=weights[ri];}
   const addY=y+radius+1;
   if(addY<height){const ai=addY*width+x;sum+=horizontal[ai];weight+=weights[ai];}
  }
 }
}

function blur(luminance:Float32Array,pixels:Uint8ClampedArray,width:number,height:number,radius:number){
 const n=luminance.length;
 const horizontal=new Float32Array(n),weights=new Float32Array(n),out=new Float32Array(n);
 if(radius<2){
  boxPass(luminance,pixels,width,height,1,horizontal,weights,out);
  return out;
 }
 const r1=Math.floor(radius/2),r2=radius-r1;
 const pass1=new Float32Array(n);
 boxPass(luminance,pixels,width,height,r1,horizontal,weights,pass1);
 boxPass(pass1,pixels,width,height,r2,horizontal,weights,out);
 return out;
}

/** Photo-only finishing after the shared renderer. Pass neighbouring rows for strips. */
export function enhancePixels(input:Uint8ClampedArray,width:number,height:number,settings?:PhotoEnhancement,referenceWidth=width,referenceHeight=height):Uint8ClampedArray {
 if(!settings||!(settings.contrast||settings.clarity||settings.sharpness||settings.brightness))return input;
 if(input.length!==width*height*4)throw new Error('Photo enhancement dimensions do not match.');
 const count=width*height,tone=new Float32Array(count),origLuma=new Float32Array(count);
 const amount=settings.contrast/100,gamma=2**(-(settings.brightness??0)/100);
 const gain=Math.min(1.7,1/Math.max(.4,settings.white-settings.black));
 for(let i=0;i<count;i++){
  const at=i*4,y=luma(input[at],input[at+1],input[at+2]);
  origLuma[i]=y;
  const contrasted=y+(clamp((y-settings.black)*gain)-y)*amount;
  tone[i]=gamma===1?contrasted:Math.pow(contrasted,gamma);
 }
 const radii=enhancementRadii(width,height,referenceWidth,referenceHeight);
 const local=settings.clarity?blur(tone,input,width,height,radii.clarity):undefined;
 const detail=settings.sharpness?blur(tone,input,width,height,radii.sharpness):undefined;
 const out=new Uint8ClampedArray(input);
 const clarityScale=settings.clarity/100*.9,sharpScale=settings.sharpness/100;
 for(let i=0;i<count;i++){
  const at=i*4;if(!input[at+3])continue;
  const y=tone[i],protection=smooth(.025,.18,y)*(1-smooth(.75,.98,y));
  const localDelta=local?clamp(y-local[i],-.09,.09)*clarityScale*protection:0;
  const difference=detail?y-detail[i]:0;
  // A soft threshold and bounded overshoot reduce noise/backscatter amplification.
  const sharpDelta=Math.sign(difference)*Math.min(.035,Math.max(0,Math.abs(difference)-2/255))*sharpScale*protection;
  const target=clamp(y+localDelta+sharpDelta),original=origLuma[i];
  const peak=Math.max(input[at],input[at+1],input[at+2])/255;
  const ratio=Math.min(target/Math.max(original,1e-6),1/Math.max(peak,1e-6));
  out[at]=input[at]*ratio;out[at+1]=input[at+1]*ratio;out[at+2]=input[at+2]*ratio;
 }
 return out;
}
