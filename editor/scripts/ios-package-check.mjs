import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const shareTypes=['public.jpeg','public.png','public.heic','public.heif','com.adobe.raw-image','public.mpeg-4','com.apple.quicktime-movie'];

function fail(message){console.error(`iOS package check failed: ${message}`);process.exit(1);}
function arg(name){const i=process.argv.indexOf(name);return i<0?undefined:process.argv[i+1];}
function run(command,args){try{return execFileSync(command,args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();}catch(error){fail(`${command} ${args.join(' ')}: ${error.stderr?.toString().trim()||error.message}`);}}
function allFiles(path){const result=[];if(!existsSync(path))return result;for(const item of readdirSync(path,{withFileTypes:true})){const full=join(path,item.name);if(item.isDirectory())result.push(...allFiles(full));else result.push(full);}return result;}
function readPlist(path){return JSON.parse(run('plutil',['-convert','json','-o','-',path]));}
function checkDeviceExecutable(executable,description){
 if(!existsSync(executable))fail(`missing ${description} executable ${executable}`);
 const archs=run('lipo',['-archs',executable]).split(/\s+/);
 if(!archs.includes('arm64'))fail(`${description} executable lacks arm64 (${archs.join(', ')})`);
 const build=run('xcrun',['vtool','-show-build',executable]);
 if(!/^\s*platform IOS\s*$/m.test(build))fail(`${description} executable is not built for physical iOS: ${build}`);
}
function checkAppGroupConfiguration(){
 const source=fileURLToPath(new URL('../ios/App/',import.meta.url));
 const project=readPlist(join(source,'App.xcodeproj','project.pbxproj'));
 const objects=project.objects;
 const targets=objects[project.rootObject].targets.map(id=>objects[id]);
 for(const name of ['App','ClearWaterShareExtension']){
  const target=targets.find(item=>item.name===name);
  if(!target)fail(`missing Xcode target ${name}`);
  const configs=objects[target.buildConfigurationList].buildConfigurations.map(id=>objects[id]);
  for(const config of configs){
   const file=config.buildSettings.CODE_SIGN_ENTITLEMENTS;
   if(!file)fail(`${name} ${config.name} is missing CODE_SIGN_ENTITLEMENTS`);
   const groups=readPlist(join(source,file))['com.apple.security.application-groups'];
   if(!Array.isArray(groups)||!groups.includes('group.com.fishese.clearwater')){
    fail(`${name} ${config.name} is missing its shared import App Group`);
   }
  }
 }
}
function checkShareExtension(app,appInfo){
 const bundle=join(app,'PlugIns','ClearWaterShareExtension.appex');
 const plist=join(bundle,'Info.plist');
 if(!existsSync(plist))fail(`missing embedded Share Extension at ${plist}`);
 const info=readPlist(plist);
 if(info.CFBundleIdentifier!=='com.fishese.clearwater.share-extension')fail(`unexpected Share Extension bundle ID ${info.CFBundleIdentifier}`);
 if(info.CFBundleShortVersionString!==appInfo.CFBundleShortVersionString||info.CFBundleVersion!==appInfo.CFBundleVersion)fail('Share Extension version must match host app');
 if(info.MinimumOSVersion!==appInfo.MinimumOSVersion)fail('Share Extension deployment target must match host app');
 const extension=info.NSExtension;
 if(extension?.NSExtensionPointIdentifier!=='com.apple.share-services')fail('Share Extension must use com.apple.share-services');
 if(extension.NSExtensionPrincipalClass!=='ClearWaterShareExtension.ShareViewController')fail('unexpected Share Extension principal class');
 const rule=extension.NSExtensionAttributes?.NSExtensionActivationRule;
 const documentTypes=appInfo.CFBundleDocumentTypes?.flatMap(document=>document.LSItemContentTypes??[])??[];
 for(const type of shareTypes){
  if(typeof rule!=='string'||!rule.includes(`UTI-CONFORMS-TO "${type}"`))fail(`Share Extension activation rule must include ${type}`);
  if(!documentTypes.includes(type))fail(`host document types must include ${type}`);
 }
 checkDeviceExecutable(join(bundle,info.CFBundleExecutable),'Share Extension');
 for(const locale of ['ja','zh-HK']){
  const strings=join(bundle,`${locale}.lproj`,'Localizable.strings');
  if(!existsSync(strings))fail(`missing ${locale} Share Extension localization`);
 }
}
function checkApp(app){
 app=resolve(app);
 if(!['App.app','ClearWater.app'].includes(basename(app)))fail(`expected an App.app or ClearWater.app bundle, got ${app}`);
 const plist=join(app,'Info.plist');if(!existsSync(plist))fail(`missing ${plist}`);
 const info=JSON.parse(run('plutil',['-convert','json','-o','-',plist]));
 if(info.CFBundleIdentifier!=='com.fishese.clearwater')fail(`unexpected bundle ID ${info.CFBundleIdentifier}`);
 if(info.CFBundleDisplayName!=='ClearWater')fail('display name must be ClearWater');
 if(info.MinimumOSVersion!=='26.0')fail(`deployment target must be 26.0, got ${info.MinimumOSVersion}`);
 for(const key of ['NSCameraUsageDescription','NSMicrophoneUsageDescription','NSPhotoLibraryAddUsageDescription'])if(!info[key])fail(`missing ${key} in Info.plist`);
 const executable=join(app,info.CFBundleExecutable);
 checkDeviceExecutable(executable,'app');
 const binary=readFileSync(executable);
 for(const plugin of ['ClearWaterExportPlugin','ClearWaterCameraPlugin','ClearWaterImportPlugin'])if(!binary.includes(Buffer.from(plugin)))fail(`native ${plugin} is missing from the compiled app`);
 const metalLibrary=join(app,'default.metallib');
 if(!existsSync(metalLibrary)||statSync(metalLibrary).size===0)fail('missing compiled Balanced Metal library');
 const web=join(app,'public'),html=join(web,'index.html');if(!existsSync(html))fail('missing bundled public/index.html');
 if(!/\b(?:src|href)="\/assets\//.test(readFileSync(html,'utf8')))fail('index.html does not use root-relative asset paths');
 const modelDir=join(web,'models'),manifestFile=join(modelDir,'manifest.json');
 if(!existsSync(manifestFile))fail('missing bundled model manifest');
 const modelManifest=JSON.parse(readFileSync(manifestFile,'utf8'));
 if(!Object.keys(modelManifest).length)fail('empty bundled model manifest');
 for(const [id,metadata] of Object.entries(modelManifest)){
  const file=join(modelDir,id+'.onnx');
  if(!existsSync(file))fail('missing bundled '+id+' model');
  const bytes=readFileSync(file);
  if(bytes.length!==metadata.bytes||createHash('sha256').update(bytes).digest('hex')!==metadata.sha256)fail('bundled '+id+' model does not match the shipping manifest');
 }
 for(const file of readdirSync(modelDir))if(file.endsWith('.onnx')&&!Object.hasOwn(modelManifest,file.slice(0,-5)))fail('unlisted bundled model '+file);
 const webFiles=allFiles(web);
 for(const asset of ['ort-wasm-simd-threaded.wasm','ort-wasm-simd-threaded.mjs','libraw.wasm']){
  const dot=asset.lastIndexOf('.'),stem=asset.slice(0,dot),ext=asset.slice(dot);
  if(!webFiles.some(file=>basename(file).startsWith(`${stem}-`)&&basename(file).endsWith(ext)))fail(`missing bundled ${asset}`);
 }
 for(const locale of ['en','zh-HK','ja']){
  const strings=join(app,`${locale}.lproj`,'InfoPlist.strings');if(!existsSync(strings))fail(`missing ${locale} permission localization`);
  const localized=JSON.parse(run('plutil',['-convert','json','-o','-',strings]));
  for(const key of ['NSCameraUsageDescription','NSMicrophoneUsageDescription','NSPhotoLibraryAddUsageDescription'])if(!localized[key])fail(`${locale} localization is missing ${key}`);
 }
 const ext=join(app,'PlugIns','ClearWaterPhotoExtension.appex');
 const extPlist=join(ext,'Info.plist');
 if(!existsSync(extPlist))fail(`missing embedded Photo Editing Extension at ${extPlist}`);
 const extInfo=JSON.parse(run('plutil',['-convert','json','-o','-',extPlist]));
 if(extInfo.CFBundleIdentifier!=='com.fishese.clearwater.photo-extension')fail(`unexpected extension bundle ID ${extInfo.CFBundleIdentifier}`);
 if(extInfo.CFBundleShortVersionString!==info.CFBundleShortVersionString||extInfo.CFBundleVersion!==info.CFBundleVersion)fail('extension version must match host app');
 if(extInfo.MinimumOSVersion!=='26.0')fail(`extension deployment target must be 26.0, got ${extInfo.MinimumOSVersion}`);
 if(extInfo.NSExtension?.NSExtensionPointIdentifier!=='com.apple.photo-editing')fail('extension must use com.apple.photo-editing');
 const mediaTypes=extInfo.NSExtension?.NSExtensionAttributes?.PHSupportedMediaTypes??[];
 if(!Array.isArray(mediaTypes)||!mediaTypes.includes('Image'))fail('extension PHSupportedMediaTypes must include Image');
 checkDeviceExecutable(join(ext,extInfo.CFBundleExecutable),'Photo Editing Extension');
 const extMetal=join(ext,'default.metallib');
 if(!existsSync(extMetal)||statSync(extMetal).size===0)fail('missing compiled Metal library in PhotoExtension');
 for(const modelName of ['WWEUIE.mlmodelc','FiveAPlus.mlmodelc']){
  const modelPath=join(ext,'Models',modelName);
  if(!existsSync(modelPath)||!statSync(modelPath).isDirectory()||readdirSync(modelPath).length===0)fail(`missing compiled CoreML model ${modelName} in PhotoExtension/Models`);
 }
 checkShareExtension(app,info);
 console.log(`Validated unsigned arm64 app, Photo Editing Extension and Share Extension: ${app}`);
}

const app=arg('--app'),ipa=arg('--ipa');
if(!app&&!ipa)fail('pass --app <ClearWater.app> and optionally --ipa <file.ipa>');
checkAppGroupConfiguration();
if(app)checkApp(app);
if(ipa){
 const archive=resolve(ipa);if(!existsSync(archive)||statSync(archive).size===0)fail(`missing or empty IPA ${archive}`);
 const entries=run('unzip',['-Z1',archive]).split(/\r?\n/);
 if(!entries.includes('Payload/ClearWater.app/Info.plist'))fail('IPA lacks Payload/ClearWater.app/Info.plist');
 if(!entries.some(path=>path.startsWith('Payload/ClearWater.app/public/models/')))fail('IPA lacks bundled model assets');
 const extracted=mkdtempSync(join(tmpdir(),'clearwater-ipa-check-'));
 try{run('unzip',['-q',archive,'-d',extracted]);checkApp(join(extracted,'Payload','ClearWater.app'));}
 finally{rmSync(extracted,{recursive:true,force:true});}
 console.log(`Validated IPA archive structure: ${archive}`);
}
