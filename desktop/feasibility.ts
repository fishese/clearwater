declare global {interface Window {desktopFiles:{invoke:(action:string,args?:unknown)=>Promise<any>};feasibility:any}}
const status=document.querySelector('pre')!;
const button=document.querySelector<HTMLButtonElement>('#run')!;
const cancel=document.querySelector<HTMLButtonElement>('#cancel')!;
const worker=new Worker('/desktop-assets/video-worker.js',{type:'module'});
let busy=false;
window.feasibility={status:{type:'ready'},async run(){if(busy)return;const source=await window.desktopFiles.invoke('pickSource');if(!source)return;window.feasibility.result=undefined;busy=true;button.disabled=true;cancel.disabled=false;worker.postMessage({type:'run',source});},cancel(){worker.postMessage({type:'cancel'});}};
worker.onmessage=async({data})=>{
  if(data.type==='io'){try{const value=await window.desktopFiles.invoke(data.action,data.args);worker.postMessage({type:'io-result',id:data.id,value});}catch(error){worker.postMessage({type:'io-result',id:data.id,error:String(error)});}return;}
  window.feasibility.status=data;status.textContent=JSON.stringify(data,null,2);
  if(data.type==='finalizing')cancel.disabled=true;
  if(data.type==='complete'||data.type==='error')window.feasibility.result=data;
  if(data.type==='idle'){busy=false;button.disabled=false;cancel.disabled=true;}
};
worker.onerror=event=>{const result={type:'error',message:event.message};window.feasibility.result=result;status.textContent=JSON.stringify(result);busy=false;button.disabled=false;cancel.disabled=true;};
button.onclick=()=>void window.feasibility.run();cancel.onclick=()=>window.feasibility.cancel();
export {};
