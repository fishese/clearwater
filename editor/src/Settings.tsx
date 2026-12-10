import {useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {ArrowLeft} from 'lucide-react';
import {LanguageSelect,t,useLanguage} from './i18n';
import {BUNDLED_MODEL_IDS,BUNDLED_MODELS,type BundledModelId} from './core/bundled-models';
import {getOfflineSettings,subscribeOfflineModels,setAutomaticOfflineModels,setSelectedOfflineModels,type OfflineModel} from './offline-models';
import OfflineModels from './OfflineModels';
import {getPlatformCapabilities} from './platform/capabilities';
import type {CustomModel} from './core/types';
import {customModelKey,type SavedCustomModel} from './custom-model-storage';
import {cameraQualityProfile} from './core/camera-quality';
import {cameraRecordingBudget,getCameraSettings,setCameraMinutes,setCameraQuality,subscribeCameraSettings,type CameraQuality,type CameraRecordingMinutes} from './core/camera-settings';
import {getIOSCameraPreferences,setIOSMicrophoneEnabled,setIOSSaveEnhancedPhotos,subscribeIOSCameraPreferences} from './platform/ios-camera';
import {currentBrowserDevice,getWebInstallState,promptWebInstall,subscribeWebInstall} from './platform/web-install';

const modelSizes:Record<BundledModelId,string>={wwe:'0.9 MB',fivea:'81 KB',shallow:'230 KB'};
const models:[OfflineModel,string,string][]=BUNDLED_MODEL_IDS.map(id=>[id,BUNDLED_MODELS[id].label,modelSizes[id]]);
const iosDownload=import.meta.env.VITE_IOS_IPA_URL?.trim();
const desktopWinSetup='https://github.com/fishese/clearwater/releases/download/desktop-v1.0.17/ClearWater-Setup-1.0.17-x64.exe';
const desktopWinPortable='https://github.com/fishese/clearwater/releases/download/desktop-v1.0.17/ClearWater-Portable-1.0.17-x64.exe';
const desktopMacDmg='https://github.com/fishese/clearwater/releases/download/desktop-v1.0.17/ClearWater-1.0.17-arm64.dmg';
function formatModelSize(bytes:number){return bytes>=1024*1024?`${(bytes/1024/1024).toFixed(1)} MB`:`${Math.max(1,Math.round(bytes/1024))} KB`;}
export default function Settings({onClose,parentAbout,onRestoreCamera,onRestoreIOSCaptures,onDeleteIOSCaptures,restoringCamera=false,savedModels=[],activeCustomModel=null,onAddCustomModel,onRenameCustomModel,onDeleteCustomModel}:{onClose:()=>void;parentAbout:boolean;onRestoreCamera?:()=>void;onRestoreIOSCaptures?:()=>void;onDeleteIOSCaptures?:()=>void;restoringCamera?:boolean;savedModels?:SavedCustomModel[];activeCustomModel?:CustomModel|null;onAddCustomModel?:()=>void;onRenameCustomModel?:(id:string,name:string)=>Promise<void>|void;onDeleteCustomModel?:(id:string)=>Promise<void>|void}){
 useLanguage();
 const capabilities=getPlatformCapabilities(),heading=useRef<HTMLHeadingElement>(null),settings=useSyncExternalStore(subscribeOfflineModels,getOfflineSettings),cameraSettings=useSyncExternalStore(subscribeCameraSettings,getCameraSettings),iosCameraSettings=useSyncExternalStore(subscribeIOSCameraPreferences,getIOSCameraPreferences),installState=useSyncExternalStore(subscribeWebInstall,getWebInstallState),[showInstallInstructions,setShowInstallInstructions]=useState(false),[renamingId,setRenamingId]=useState<string|null>(null),[renameDraft,setRenameDraft]=useState(''),[modelBusyId,setModelBusyId]=useState<string|null>(null),device=currentBrowserDevice(),cameraProfile=cameraQualityProfile(cameraSettings.quality,capabilities.platform==='android'||capabilities.nativeCamera);
 const activeKey=activeCustomModel?customModelKey(activeCustomModel):'';
 async function commitRename(id:string){
  const trimmed=renameDraft.trim();if(!trimmed||!onRenameCustomModel)return;
  setModelBusyId(id);try{await onRenameCustomModel(id,trimmed);setRenamingId(null);setRenameDraft('');}finally{setModelBusyId(null);}
 }
 async function removeSavedModel(id:string){
  if(!onDeleteCustomModel)return;
  setModelBusyId(id);try{await onDeleteCustomModel(id);if(renamingId===id){setRenamingId(null);setRenameDraft('');}}finally{setModelBusyId(null);}
 }
 const installWebApp=()=>{if(installState==='prompt')void promptWebInstall().then(outcome=>{if(outcome!=='accepted')setShowInstallInstructions(true);});else setShowInstallInstructions(true);};
 useEffect(()=>{const previous=document.activeElement as HTMLElement|null;heading.current?.focus();const escape=(event:KeyboardEvent)=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();onClose();}};window.addEventListener('keydown',escape);return()=>{window.removeEventListener('keydown',escape);if(previous?.isConnected)previous.focus({preventScroll:true});};},[onClose]);
 return <main className="settings-page" aria-labelledby="settings-title">
  <header className="settings-header"><h1 id="settings-title" tabIndex={-1} ref={heading}>{t('Settings')}</h1><button className="button secondary settings-close" onClick={onClose}><ArrowLeft size={16}/>{parentAbout?t('About & guide'):t('Back to editor')}</button></header>
  <section><h2>{t('Language')}</h2><LanguageSelect/></section>
  {(capabilities.webStreamCamera||capabilities.nativeCamera)&&<section><h2 id="camera-quality-heading">{t('Camera quality')}</h2>
   <div className="camera-quality-options" role="radiogroup" aria-labelledby="camera-quality-heading">{(['auto','standard','high'] as CameraQuality[]).map(quality=><label className="camera-quality-choice" key={quality}><input type="radio" name="camera-recording-quality" checked={cameraSettings.quality===quality} onChange={()=>setCameraQuality(quality)}/><span>{t(quality==='auto'?'Auto':quality==='standard'?'Standard':'High')}</span></label>)}</div>
   <p className="camera-quality-caption">{capabilities.platform==='android'?t('Target {0}p · frame rate and bitrate selected by device.',[cameraProfile.maxHeight]):t('Up to {0}p · {1} Mbps video · {2} kbps audio. Device limits may reduce quality.', [cameraProfile.maxHeight,cameraProfile.videoBitrate/1_000_000,cameraProfile.audioBitrate/1_000])}</p>
   <h3 className="camera-duration-heading" id="camera-duration-heading">{t('Camera recording length')}</h3>
   <div className="camera-duration-options" role="radiogroup" aria-labelledby="camera-duration-heading">{([1,3,5] as CameraRecordingMinutes[]).map(minutes=>{const budget=cameraRecordingBudget(minutes,cameraProfile);return <label className="camera-duration-choice" key={minutes}><input type="radio" name="camera-recording-minutes" checked={cameraSettings.minutes===minutes} onChange={()=>setCameraMinutes(minutes)}/><span>{t('{0} min', [minutes])}</span><small>{capabilities.nativeCamera?t('{0} MB video · private copy stored in app',[budget.estimatedFileMB]):t('{0} MB video · {1}–{2} MB RAM · {3} MB storage', [budget.estimatedFileMB,budget.estimatedPeakRamMB.min,budget.estimatedPeakRamMB.max,budget.estimatedStorageMB])}</small></label>;})}</div>
   {!capabilities.nativeCamera&&<p>{t('Video size and memory use are estimates. Actual memory varies by device and browser. Storage includes the enhanced video and its private copy.')}</p>}
   {capabilities.nativeCamera&&<><label className="settings-check"><input type="checkbox" checked={iosCameraSettings.microphoneEnabled} onChange={event=>setIOSMicrophoneEnabled(event.target.checked)}/><span>{t('Microphone on by default')}</span></label><label className="settings-check"><input type="checkbox" checked={iosCameraSettings.saveEnhancedPhotos} onChange={event=>setIOSSaveEnhancedPhotos(event.target.checked)}/><span>{t('Also save enhanced photos and videos to Photos')}</span></label><p>{t('Private camera captures stay inside ClearWater. Photos receives a separate copy only when you save one there. Clear collection hides captures; restore them in Settings or permanently delete their private files.')}</p></>}
  </section>}
  <section><h2>{t('Offline models')}</h2>
   {capabilities.bundledModels?<p>{t(capabilities.platform==='android'?'The Android app includes all supplied models. No model download is needed.':'The native app includes bundled models. No model download is needed.')}</p>:<>
    <label className="settings-check"><input type="checkbox" checked={settings.automatic} onChange={event=>setAutomaticOfflineModels(event.target.checked)}/><span>{t('Auto-download when installed')}</span></label>
    <p>{t('Downloads selected models when opened from your Home Screen or installed app. Keep the app open until ready. Mobile data may be used.')}</p>
    <div className="offline-model-choices">{models.map(([id,label,size])=><label className="settings-check" key={id}><input type="checkbox" aria-label={label} checked={settings.models.includes(id)} onChange={event=>setSelectedOfflineModels(event.target.checked?[...settings.models,id]:settings.models.filter(model=>model!==id))}/><span>{label}</span><small>{size}</small></label>)}</div>
    <p>{t('Selected models share about 15 MB of processing runtimes. Unchecking removes that cached model; using it in the editor can download it again. Your photos and edits are kept.')}</p>
    <OfflineModels/>
   </>}
  </section>
  {capabilities.platform==='web'&&<section><h2>{t('Install')}</h2><div className="settings-install">
   {installState!=='installed'&&<button className="button primary" type="button" onClick={installWebApp}>{t('Install web app')}</button>}
   <a className="button secondary" href="https://github.com/fishese/clearwater/releases/latest/download/clearwater-release.apk">{t('Install Android (APK)')}</a>
   {iosDownload?<a className="button secondary" href={iosDownload}>{t('Unsigned sideload IPA')}</a>:<span className="about-ios" aria-disabled="true">{t('Unsigned sideload IPA')} · {t('Not published yet')}</span>}
   <a className="button secondary" href={desktopWinSetup}>{t('Windows installer (x64)')}</a>
   <a className="button secondary" href={desktopWinPortable}>{t('Windows portable (x64)')}</a>
   <a className="button secondary" href={desktopMacDmg}>{t('macOS Apple Silicon (DMG)')}</a>
   <a href="https://github.com/fishese/clearwater/releases/latest" target="_blank" rel="noreferrer">{t('Release notes')}</a>
  </div>
   {showInstallInstructions&&installState!=='installed'&&<p role="status">{device==='ios'?t('Use Share to add this page to your Home Screen. If unavailable, open it in Safari.'):device==='desktop'&&/Macintosh.*Safari/i.test(navigator.userAgent)&&!/Chrome|Chromium|Edg|OPR/i.test(navigator.userAgent)?t('In Safari, choose File > Add to Dock.'):t('Use your browser menu to install this site or add it to your Home Screen.')}</p>}
  </section>}
  {capabilities.androidLinkedCapture&&onRestoreCamera&&<section><h2>{t('Camera originals')}</h2><p>{t('Clear collection keeps linked camera originals and edits. Restore them here without creating another gallery image.')}</p><button className="button secondary" disabled={restoringCamera} onClick={onRestoreCamera}>{restoringCamera?t('Restoring…'):t('Restore camera collection')}</button></section>}
  {capabilities.nativeCamera&&onDeleteIOSCaptures&&<section><h2>{t('Private camera captures')}</h2><p>{t('Private camera captures stay inside ClearWater. Photos receives a separate copy only when you save one there. Clear collection hides captures; restore them in Settings or permanently delete their private files.')}</p>{onRestoreIOSCaptures&&<button className="button secondary" disabled={restoringCamera} onClick={onRestoreIOSCaptures}>{restoringCamera?t('Restoring…'):t('Restore hidden captures')}</button>}<p>{t('Deleting private captures here permanently removes their private source files and saved edits from ClearWater. Copies in Photos are unchanged.')}</p><button className="button secondary" disabled={restoringCamera} onClick={onDeleteIOSCaptures}>{restoringCamera?t('Deleting…'):t('Delete private camera captures')}</button></section>}
  <section><h2>{t('Saved custom models')}</h2><p>{t('Each collection item keeps its own edits and engine choice. Save compatible ONNX models here to switch between them in the editor and batch processing.')}</p>
   {savedModels.length>0?<div className="saved-model-list">{savedModels.map(model=>{const isActive=activeKey===model.id,busy=modelBusyId===model.id,rangeText=`${model.config.inputRange==='signed'?'−1..1':'0..1'} → ${model.config.outputRange==='signed'?'−1..1':'0..1'}`;return <div className="saved-model-row" key={model.id}>
    {renamingId===model.id?<div className="saved-model-rename"><input type="text" maxLength={255} aria-label={t('Model name')} value={renameDraft} disabled={busy} onChange={e=>setRenameDraft(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();void commitRename(model.id);}else if(e.key==='Escape'){e.stopPropagation();setRenamingId(null);setRenameDraft('');}}}/><button type="button" className="button primary" disabled={busy||!renameDraft.trim()} onClick={()=>void commitRename(model.id)}>{t('Save')}</button><button type="button" className="button secondary" disabled={busy} onClick={()=>{setRenamingId(null);setRenameDraft('');}}>{t('Cancel')}</button></div>:<><div className="saved-model-meta"><strong>{model.config.name}</strong>{isActive&&<span className="saved-model-badge">{t('Active')}</span>}<small>{formatModelSize(model.size)} · {rangeText}</small></div><div className="saved-model-actions">{onRenameCustomModel&&<button type="button" className="text-button" disabled={busy} onClick={()=>{setRenamingId(model.id);setRenameDraft(model.config.name);}}>{t('Rename')}</button>}{onDeleteCustomModel&&<button type="button" className="text-button" disabled={busy} onClick={()=>void removeSavedModel(model.id)}>{t('Remove')}</button>}</div></>}
   </div>;})}</div>:<p>{t('No custom models saved on this device yet.')}</p>}
   {onAddCustomModel&&<button type="button" className="button secondary" onClick={onAddCustomModel}>{t('Add custom ONNX model')}</button>}
  </section>
 </main>;
}
