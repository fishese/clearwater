import { AI_ENGINES, aiExplanationLabel, isAIEngine } from './bundled-models';
import { DEFAULT_HINTS, DEFAULT_MANUAL, type Analysis, type Hints, type Recipe, type Suggestion } from './types';
import { isValidPhotoFinishSettings } from './photo-finish';
import {validCrop} from './crop';
import {videoDurationExceeds} from './platform-limits';

export const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const smooth = (lo: number, hi: number, x: number) => { const t = clamp((x-lo)/(hi-lo)); return t*t*(3-2*t); };
const luminance = (r: number, g: number, b: number) => .2126*r + .7152*g + .0722*b;
const decode = (v: number) => v <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4;
const encode = (v: number) => v <= .0031308 ? 12.92*v : 1.055*v**(1/2.4)-.055;
const linear = Float32Array.from({length: 4097}, (_,i) => decode(i/4096));
const linearByByte = Float32Array.from({length: 256}, (_, i) => linear[Math.round(i / 255 * 4096)]);
const srgb = Float32Array.from({length: 4097}, (_,i) => encode(i/4096));
const toLinear = (v: number) => linear[Math.round(clamp(v)*4096)];
const toSrgb = (v: number) => srgb[Math.round(clamp(v)*4096)];

/** Display-encoded SDR statistics. Subsample spatially; ignore alpha-zero pixels. */
export function analyse(data: Uint8ClampedArray, width: number, height: number): Analysis {
  const sum=[0,0,0], neutral=[0,0,0], histogram=new Uint32Array(256);
  let count=0, neutralCount=0, clipped=0;
  const step=Math.max(1, Math.floor(Math.max(width,height)/384));
  for(let y=0; y<height; y+=step) for(let x=0; x<width; x+=step) {
    const i=(y*width+x)*4; if(data[i+3]<128) continue;
    const r=data[i],g=data[i+1],b=data[i+2], l=luminance(r,g,b);
    const max=Math.max(r,g,b), min=Math.min(r,g,b);
    count++; sum[0]+=r;sum[1]+=g;sum[2]+=b; histogram[Math.round(l)]++;
    if(max>=250) clipped++;
    // Exclude near-black, clipped and strongly chromatic pixels from neutral hints.
    if(l>25 && l<225 && max<248 && (max-min)/Math.max(max,1)<.75) {
      neutralCount++;neutral[0]+=r;neutral[1]+=g;neutral[2]+=b;
    }
  }
  const mean=sum.map(v=>v/Math.max(count,1)) as Analysis['mean'];
  const n=(neutralCount>count*.08 ? neutral.map(v=>v/neutralCount) : mean) as Analysis['mean'];
  const percentile=(q:number)=>{let total=0;for(let i=0;i<256;i++){total+=histogram[i];if(total>=Math.max(1,count*q))return i/255;}return 0;};
  return {mean,neutral:n,p05:percentile(.05),p50:percentile(.5),p95:percentile(.95),
    clipping:clipped/Math.max(1,count),redRatio:mean[0]/Math.max(1,(mean[1]+mean[2])/2),
    magenta:(mean[0]+mean[2])/Math.max(2,2*mean[1]),confidence:neutralCount>count*.2?'medium':'low'};
}

/** FUnIE-GAN is no longer bundled. Older recipes keep their other settings and open on WWE-UIE. */
export function migrateRetiredEngine<T extends {engine:string;auto?:{explanation?:string}}>(recipe:T):T {
  if(recipe?.engine!=='funie') return recipe;
  const explanation=recipe.auto?.explanation;
  return {...recipe,engine:'wwe',...(recipe.auto?{auto:{...recipe.auto,explanation:typeof explanation==='string'?explanation.replace(/^FUnIE-GAN/,'WWE-UIE'):explanation}}:{})};
}

export function suggest(a: Analysis, hints: Hints, engine: Recipe['engine']='balanced'): Suggestion {
  if(isAIEngine(engine)) return {gains:[1,1,1],redMix:0,haze:0,highlights:0,mode:'gentle',
    explanation:`${aiExplanationLabel(engine)} runs on the original photo. Its 256 × 256 colour correction is transferred to the original resolution. Dive hints are used by Balanced restoration only; use manual controls to refine AI results.`};
  const [r,g,b]=a.mean;
  if(engine==='baseline') return {
    gains:[clamp(128/Math.max(r,1),.5,2),clamp(128/Math.max(g,1),.8,1.5),clamp(128/Math.max(b,1),.8,1.2)],
    redMix:clamp((60-r)/60)*.35,haze:0,highlights:0,mode:'restore',
    explanation:'Original heuristic: averages toward 128, bounded RGB gains, extra red below 60. Useful for comparison.',
  };
  const filter = hints.filter==='yes' || (hints.filter==='auto' && (a.redRatio>1.5 || (a.magenta>1.55 && r>80)));
  const surface=hints.scene==='surface';
  const weakRed=clamp((.8-a.redRatio)/.8);
  let gains: [number,number,number]=[1,1,1], redMix=0;
  let mode: Suggestion['mode']='gentle';
  if(filter) {
    // Relative balance, normalized to preserve original estimated luminance.
    const target=(a.neutral[0]+a.neutral[1]+a.neutral[2])/3;
    gains=a.neutral.map(v=>clamp((target/Math.max(v,12))**.8,.35,2.7)) as typeof gains;
    const norm=luminance(r,g,b)/Math.max(1,luminance(r*gains[0],g*gains[1],b*gains[2]));
    gains=gains.map(v=>v*norm) as typeof gains;
    mode='filter';
  } else if(!surface && weakRed>.08) {
    const depth=hints.depth===null?1: .75+.4*clamp(hints.depth/30);
    const green=hints.water==='green' || (hints.water==='auto' && g>b*1.08);
    gains=[1+weakRed*1.2, green? .86:1, green?1:.85];
    redMix=weakRed*.72*depth;
    mode='restore';
  } else if(!surface) {
    const target=(a.neutral[0]+a.neutral[1]+a.neutral[2])/3;
    gains=a.neutral.map(v=>clamp((target/Math.max(12,v))**.35,.85,1.2)) as typeof gains;
  }
  const haze=!surface && a.p05>.12 && a.p95-a.p05<.6 ? clamp((a.p05-.1)*.5,0,.09):0;
  const highlights = a.clipping>.008 ? -.12:0;
  const explanation=filter ? 'Red / magenta cast detected. Balancing channels while keeping the scene’s brightness.' :
    surface ? 'Surface mode keeps natural warm light. Fine-tune warmth and tint, or enable red-filter correction.' :
    mode==='restore' ? (a.redRatio<.15 ? 'Very little red remains. A conservative colour reconstruction is suggested; original colours are uncertain.' : 'Blue / green cast detected. Restoring warmth while preserving the water’s character.') :
    haze>0 ? 'Colour is fairly balanced. A little haze reduction is suggested.' : 'A gentle colour balance is suggested. Use manual controls to refine it.';
  return {gains,redMix,haze,highlights,mode,explanation};
}

export function makeRecipe(a:Analysis,hints:Hints={...DEFAULT_HINTS}):Recipe {
  return {version:1,engine:'balanced',strength:.8,hints,auto:suggest(a,hints),manual:structuredClone(DEFAULT_MANUAL)};
}

/** New photos start with WWE-UIE and a modest Balanced follow-up.
 * makeRecipe stays the classical Balanced default for the live camera, which does not run ONNX.
 */
export function makePhotoRecipe(a:Analysis,hints:Hints={...DEFAULT_HINTS}):Recipe {
  const recipe=makeRecipe(a,hints);
  return {...recipe,engine:'wwe',auto:suggest(a,hints,'wwe'),balancedAfterAI:{strength:.3}};
}

/** Imported videos start with Five A+ sampled colour.
 * Live camera capture keeps makeRecipe: its preview is a WebGL Balanced shader.
 * Camera recordings already contain that correction and open at strength 0.
 */
export function makeVideoRecipe(a:Analysis,hints:Hints={...DEFAULT_HINTS}):Recipe {
  const recipe=makeRecipe(a,hints);
  return {...recipe,engine:'fivea',auto:suggest(a,hints,'fivea'),videoCorrection:{mode:'sampled',interval:5,referenceTime:0}};
}

/** Shared, deterministic CPU renderer used for preview and source-resolution export.
 * RGB correction is tuned in display-encoded SDR; automatic blend and exposure are linear-light.
 * Haze is bounded global veil/contrast reduction, not physical depth reconstruction.
 */
export function renderPixels(input:Uint8ClampedArray,recipe:Recipe,neuralBase?:Uint8ClampedArray,balancedAfterAI?:Suggestion):Uint8ClampedArray {
  if(isAIEngine(recipe.engine)&&!neuralBase) throw new Error('AI correction is not ready.');
  if(neuralBase&&neuralBase.length!==input.length) throw new Error('AI correction dimensions do not match.');
  const out=new Uint8ClampedArray(input.length);
  const {auto:a,manual:m,strength:s}=recipe;
  const cameraMatrix=!neuralBase?recipe.cameraColour?.matrix:undefined;
  const warmth=m.warmth/100,tint=m.tint/100;
  const gains=[m.neutral[0]*2**(warmth*.45+m.red/100*.8),m.neutral[1]*2**(-tint*.4),m.neutral[2]*2**(-warmth*.45)];
  const exposure=2**m.exposure;
  const afterStrength=neuralBase&&balancedAfterAI?clamp(recipe.balancedAfterAI?.strength??0):0;
  const followGains=afterStrength&&balancedAfterAI?balancedAfterAI.gains.map(g=>1+(g-1)*afterStrength):[1,1,1];
  const followRedMix=afterStrength&&balancedAfterAI?balancedAfterAI.redMix*afterStrength:0;
  const haze=clamp((neuralBase?(balancedAfterAI?.haze??0)*afterStrength:a.haze*s)+m.haze/100*.12,-.1,.18);
  const highlights=clamp(m.highlights/100+(neuralBase?(balancedAfterAI?.highlights??0)*afterStrength:a.highlights*s),-1,1);
  const shadows=m.shadows/100;
  const contrast=1+m.contrast/100*.65;
  const invOneMinusHaze=1/(1-haze),veilScale=contrast*invOneMinusHaze,veilOffset=.5-(haze*invOneMinusHaze+.5)*contrast;
  const invS=1-s,hlScale=highlights*.65,shScale=shadows*.16,vibScale=m.vibrance/100*.8;
  const [g0,g1,g2]=gains,[ag0,ag1,ag2]=a.gains,[fg0,fg1,fg2]=followGains,inv255=1/255;
  const hasAfter=!!(afterStrength&&balancedAfterAI),aRedMix=a.redMix;
  for(let i=0;i<input.length;i+=4) {
    const rByte=input[i],gByte=input[i+1],bByte=input[i+2];
    let r=rByte*inv255,g=gByte*inv255,b=bByte*inv255;
    const origR=linearByByte[rByte],origG=linearByByte[gByte],origB=linearByByte[bByte];
    // Cross-channel red reconstruction favours foreground green over pure blue water.
    if(neuralBase) {
      r=toSrgb(origR*invS+linearByByte[neuralBase[i]]*s);
      g=toSrgb(origG*invS+linearByByte[neuralBase[i+1]]*s);
      b=toSrgb(origB*invS+linearByByte[neuralBase[i+2]]*s);
    } else {
      const cr=cameraMatrix?clamp(cameraMatrix[0]*r+cameraMatrix[1]*g+cameraMatrix[2]*b+cameraMatrix[3]):undefined;
      const cg=cameraMatrix?clamp(cameraMatrix[4]*r+cameraMatrix[5]*g+cameraMatrix[6]*b+cameraMatrix[7]):undefined;
      const cb=cameraMatrix?clamp(cameraMatrix[8]*r+cameraMatrix[9]*g+cameraMatrix[10]*b+cameraMatrix[11]):undefined;
      const restoredR=cr??clamp(r*ag0+aRedMix*Math.max(0,g-.3*b)*(1-.45*smooth(.65,1,Math.max(r,g,b))));
      r=toSrgb(origR*invS+toLinear(restoredR)*s);
      g=toSrgb(origG*invS+toLinear(cg??g*ag1)*s);
      b=toSrgb(origB*invS+toLinear(cb??b*ag2)*s);
    }
    if(hasAfter) {
      // This optional low-strength finish blends its channel gains in display-encoded RGB
      // to avoid another six transfer-table lookups per pixel in the full-resolution pass.
      r=clamp(r*fg0+followRedMix*Math.max(0,g-.3*b)*(1-.45*smooth(.65,1,Math.max(r,g,b))));
      g=clamp(g*fg1);b=clamp(b*fg2);
    }
    r=clamp(r*g0);g=clamp(g*g1);b=clamp(b*g2);
    let lr=toLinear(r)*exposure,lg=toLinear(g)*exposure,lb=toLinear(b)*exposure;
    const l=luminance(lr,lg,lb);
    const adjusted=l*(1+hlScale*smooth(.18,.95,l)) + shScale*(1-smooth(0,.5,l));
    const ratio=adjusted/Math.max(l,.00001);
    lr*=ratio;lg*=ratio;lb*=ratio;
    r=toSrgb(lr);g=toSrgb(lg);b=toSrgb(lb);
    r=clamp(r*veilScale+veilOffset);g=clamp(g*veilScale+veilOffset);b=clamp(b*veilScale+veilOffset);
    const y=luminance(r,g,b),sat=Math.max(r,g,b)-Math.min(r,g,b);
    const vib=1+vibScale*(1-sat);
    out[i]=clamp(y+(r-y)*vib)*255;out[i+1]=clamp(y+(g-y)*vib)*255;out[i+2]=clamp(y+(b-y)*vib)*255;
    out[i+3]=input[i+3];
  }
  return out;
}

export function parseRecipe(value:unknown): Recipe {
  if(!value || typeof value!=='object') throw new Error('This is not a ClearWater recipe.');
  const r=migrateRetiredEngine(value as Recipe & {engine:string}) as Recipe;
    // Recipes travel between devices. The video worker clamps a fixed reference to the loaded clip.
    if(r.videoCorrection!==undefined&&(!r.videoCorrection||typeof r.videoCorrection!=='object'||Array.isArray(r.videoCorrection)||!['sampled','fixed'].includes(r.videoCorrection.mode)||![2,5,10].includes(r.videoCorrection.interval)||!Number.isFinite(r.videoCorrection.referenceTime)||r.videoCorrection.referenceTime<0||videoDurationExceeds(r.videoCorrection.referenceTime,'desktop',true)))throw new Error('Invalid video correction settings.');
  const finite=(v:unknown,lo:number,hi:number)=>typeof v==='number'&&Number.isFinite(v)&&v>=lo&&v<=hi;
  const triple=(v:unknown,lo:number,hi:number)=>Array.isArray(v)&&v.length===3&&v.every(n=>finite(n,lo,hi));
  if(r.cameraColour!==undefined&&(!r.cameraColour||r.cameraColour.source!=='fivea'||!Array.isArray(r.cameraColour.matrix)||r.cameraColour.matrix.length!==12||r.cameraColour.matrix.some((v,i)=>!finite(v,i%4===3?-.4:-2,i%4===3?.4:3))||!['balanced','baseline'].includes(r.engine)))throw new Error('Invalid camera AI colour settings.');
  if(r.enhancement!==undefined&&(!r.enhancement||!(['contrast','clarity','sharpness'] as const).every(k=>finite(r.enhancement![k],0,100))||!finite(r.enhancement.black,0,.2)||!finite(r.enhancement.white,.6,1)||(r.enhancement.brightness!==undefined&&!finite(r.enhancement.brightness,-100,100))||(r.enhancement.autoApplied!==undefined&&typeof r.enhancement.autoApplied!=='boolean')))throw new Error('Invalid photo enhancement settings.');
  if(r.adaptiveFinish!==undefined&&!isValidPhotoFinishSettings(r.adaptiveFinish))throw new Error('Invalid adaptive photo finish settings.');
  if(r.crop!==undefined&&!validCrop(r.crop))throw new Error('Invalid crop settings.');
  if(r.balancedAfterAI!==undefined&&(!r.balancedAfterAI||typeof r.balancedAfterAI!=='object'||Array.isArray(r.balancedAfterAI)||!finite(r.balancedAfterAI.strength,0,1)))throw new Error('Invalid Balanced after AI settings.');
  if(r.customModel!==undefined&&(!r.customModel||typeof r.customModel!=='object'||Array.isArray(r.customModel)||!/^[a-f0-9]{64}$/.test(r.customModel.sha256)||typeof r.customModel.name!=='string'||r.customModel.name.length>255||!['unit','signed'].includes(r.customModel.inputRange)||!['unit','signed'].includes(r.customModel.outputRange)))throw new Error('Invalid custom model settings.');
  if(r.version!==1 || !(['balanced','baseline',...AI_ENGINES] as readonly string[]).includes(r.engine) || !finite(r.strength,0,1) ||
    !r.hints || !['auto','underwater','surface'].includes(r.hints.scene) || !['auto','blue','green'].includes(r.hints.water) ||
    !['auto','yes','no'].includes(r.hints.filter) || !(r.hints.depth===null||finite(r.hints.depth,0,100)) ||
    !r.auto || !triple(r.auto.gains,0,5) || !finite(r.auto.redMix,0,2) || !finite(r.auto.haze,-.2,.2) || !finite(r.auto.highlights,-1,1) ||
    !['restore','filter','gentle'].includes(r.auto.mode) || typeof r.auto.explanation!=='string' || r.auto.explanation.length>500 ||
    !r.manual || !triple(r.manual.neutral,.1,10) || !finite(r.manual.exposure,-2,2) ||
    !(['warmth','tint','red','highlights','shadows','contrast','haze','vibrance'] as const).every(k=>finite(r.manual[k],-100,100)))
    throw new Error('Unsupported or invalid recipe. Use a version 1 ClearWater recipe.');
  return structuredClone(r);
}
