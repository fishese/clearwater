package com.fishese.clearwater;

import android.app.Activity;
import android.Manifest;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.util.Base64;
import android.util.Log;
import android.util.AtomicFile;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.*;
import com.getcapacitor.annotation.*;
import java.io.*;
import java.util.*;
import java.util.concurrent.*;
import org.json.JSONObject;

/** User-selected SAF folders plus the app-private custom model slots. Existing SAF documents are never overwritten. */
@CapacitorPlugin(name = "ClearWaterFiles", permissions = {@Permission(alias="mediaLocation", strings={Manifest.permission.ACCESS_MEDIA_LOCATION})})
public class ClearWaterFilesPlugin extends Plugin {
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Set<String> folders = new HashSet<>(), created = new HashSet<>(), captureCreated = new HashSet<>(), downloadCreated = new HashSet<>(), galleryExportCreated = new HashSet<>(), documentCreated = new HashSet<>();
    private final Map<String, WriteSession> writes = new HashMap<>();
    private final Map<String, ModelWriteSession> modelWrites = new HashMap<>();
    private final Map<String, File> sharedFiles = new HashMap<>();
    private final List<JSObject> shares = new ArrayList<>();
    private String shareError;
    private static class WriteSession {
        final Uri uri; final OutputStream stream; final boolean mediaStore, cameraCapture, cameraUpdate; final File stageFile, backupFile; final String fallbackName;
        WriteSession(Uri uri, OutputStream stream, boolean mediaStore, boolean cameraCapture, String fallbackName) { this(uri,stream,mediaStore,cameraCapture,false,null,null,fallbackName); }
        WriteSession(Uri uri, OutputStream stream, boolean mediaStore, boolean cameraCapture, boolean cameraUpdate, File stageFile, File backupFile, String fallbackName) { this.uri=uri;this.stream=stream;this.mediaStore=mediaStore;this.cameraCapture=cameraCapture;this.cameraUpdate=cameraUpdate;this.stageFile=stageFile;this.backupFile=backupFile;this.fallbackName=fallbackName; }
    }
    private static class ModelWriteSession {
        final AtomicFile atomic; final File target; final FileOutputStream stream; final long expected; final String slot; long written;
        ModelWriteSession(AtomicFile atomic, File target, FileOutputStream stream, long expected, String slot) { this.atomic=atomic;this.target=target;this.stream=stream;this.expected=expected;this.slot=slot; }
    }
    private File modelFile(String slot) { return new File(getContext().getFilesDir(), "custom-model-"+slot+".onnx"); }
    private android.content.SharedPreferences modelPreferences() { return getContext().getSharedPreferences("clearwater-custom-model", android.content.Context.MODE_PRIVATE); }
    private android.content.SharedPreferences cameraPreferences() { return getContext().getSharedPreferences("clearwater-camera-captures", android.content.Context.MODE_PRIVATE); }
    private boolean rememberCameraCapture(String uri) {
        Set<String> entries=new HashSet<>(cameraPreferences().getStringSet("owned",Collections.emptySet()));entries.add(uri);
        return cameraPreferences().edit().putStringSet("owned",entries).commit();
    }
    private boolean ownsCameraCapture(String uri) { return cameraPreferences().getStringSet("owned",Collections.emptySet()).contains(uri); }
    private boolean forgetCameraCapture(String uri) {
        Set<String> entries=new HashSet<>(cameraPreferences().getStringSet("owned",Collections.emptySet()));entries.remove(uri);
        return cameraPreferences().edit().putStringSet("owned",entries).commit();
    }
    private JSONObject modelDescriptor() throws Exception {
        String value=modelPreferences().getString("descriptor",null);if(value==null)return null;
        JSONObject descriptor=new JSONObject(value);String sha=descriptor.optString("sha256"),name=descriptor.optString("name"),input=descriptor.optString("inputRange"),output=descriptor.optString("outputRange"),slot=descriptor.optString("slot");long size=descriptor.optLong("size",-1);
        if(!sha.matches("[a-f0-9]{64}")||name.isEmpty()||name.length()>255||!(input.equals("unit")||input.equals("signed"))||!(output.equals("unit")||output.equals("signed"))||!(slot.equals("a")||slot.equals("b"))||size<=0||size>64L*1024*1024)throw new IOException("Saved model settings are damaged.");
        return descriptor;
    }
    private JSONObject customConfig(JSONObject descriptor) throws Exception {
        JSONObject result=new JSONObject();result.put("sha256",descriptor.getString("sha256"));result.put("name",descriptor.getString("name"));result.put("inputRange",descriptor.getString("inputRange"));result.put("outputRange",descriptor.getString("outputRange"));return result;
    }
    @PluginMethod public void getRememberedModel(PluginCall call) { io.execute(()->{try {
        JSONObject descriptor=modelDescriptor();JSObject result=new JSObject();result.put("present",descriptor!=null);
        if(descriptor!=null){File file=modelFile(descriptor.getString("slot"));long size=descriptor.getLong("size");result.put("config",customConfig(descriptor));result.put("size",size);result.put("hasFile",file.isFile()&&file.length()==size);}
        else result.put("hasFile",false);
        call.resolve(result);
    }catch(Exception error){call.reject("Saved custom model settings are damaged.",error);}}); }
    @PluginMethod public void beginModelWrite(PluginCall call) { io.execute(()->{try {
        if(!modelWrites.isEmpty())throw new IOException("A custom model save is already in progress.");
        long size=call.getLong("size",-1L);if(size<=0||size>64L*1024*1024)throw new IOException("Custom model must be under 64 MB.");
        JSONObject old=modelDescriptor();String active=old==null?"b":old.getString("slot"),slot=active.equals("a")?"b":"a";
        File target=modelFile(slot);AtomicFile atomic=new AtomicFile(target);FileOutputStream stream=atomic.startWrite();String id=UUID.randomUUID().toString();modelWrites.put(id,new ModelWriteSession(atomic,target,stream,size,slot));JSObject result=new JSObject();result.put("id",id);call.resolve(result);
    }catch(Exception error){call.reject("Could not prepare private model storage.",error);}}); }
    @PluginMethod public void writeModelChunk(PluginCall call) { io.execute(()->{try {
        ModelWriteSession session=modelWrites.get(call.getString("id"));String data=call.getString("data");if(session==null||data==null||data.length()>350000)throw new IOException("Invalid model write session or chunk.");
        byte[] bytes=Base64.decode(data,Base64.NO_WRAP);if(bytes.length>262144||session.written+bytes.length>session.expected)throw new IOException("Invalid model size.");session.stream.write(bytes);session.written+=bytes.length;call.resolve();
    }catch(Exception error){call.reject("Could not save the custom model.",error);}}); }
    @PluginMethod public void finishModelWrite(PluginCall call) { io.execute(()->{
        String id=call.getString("id");ModelWriteSession session=modelWrites.remove(id);if(session==null){call.reject("Model write session is closed.");return;}
        if(call.getBoolean("abort",false)){try{session.atomic.failWrite(session.stream);}catch(Exception ignored){}call.resolve();return;}
        try {
            if(session.written!=session.expected)throw new IOException("Custom model is incomplete.");
            JSObject config=call.getObject("config");if(config==null)throw new IOException("Missing model settings.");
            String sha=config.getString("sha256"),name=config.getString("name"),input=config.getString("inputRange"),output=config.getString("outputRange");
            if(sha==null||!sha.matches("[a-f0-9]{64}")||name==null||name.isEmpty()||name.length()>255||!("unit".equals(input)||"signed".equals(input))||!("unit".equals(output)||"signed".equals(output)))throw new IOException("Invalid model settings.");
            session.atomic.finishWrite(session.stream);
            JSONObject descriptor=new JSONObject();descriptor.put("sha256",sha);descriptor.put("name",name);descriptor.put("inputRange",input);descriptor.put("outputRange",output);descriptor.put("slot",session.slot);descriptor.put("size",session.expected);
            String previous=modelPreferences().getString("descriptor",null);
            if(!modelPreferences().edit().putString("descriptor",descriptor.toString()).commit()){
                if(previous==null)modelPreferences().edit().remove("descriptor").commit();else modelPreferences().edit().putString("descriptor",previous).commit();
                session.target.delete();throw new IOException("Could not save model settings.");
            }
            call.resolve();
        }catch(Exception error){try{session.atomic.failWrite(session.stream);}catch(Exception ignored){}call.reject("Could not save the custom model.",error);}
    }); }
    @PluginMethod public void readModelChunk(PluginCall call) { io.execute(()->{try {
        JSONObject descriptor=modelDescriptor();if(descriptor==null)throw new IOException("No custom model is saved.");long size=descriptor.getLong("size"),offset=call.getLong("offset",-1L);int length=call.getInt("length",0);if(offset<0||offset>size||length<0||length>262144||offset+length>size)throw new IOException("Invalid model read range.");
        File file=modelFile(descriptor.getString("slot"));if(!file.isFile()||file.length()!=size)throw new FileNotFoundException("Saved custom model is missing.");byte[] bytes=new byte[length];try(RandomAccessFile input=new RandomAccessFile(file,"r")){input.seek(offset);input.readFully(bytes);}
        JSObject result=new JSObject();result.put("data",Base64.encodeToString(bytes,Base64.NO_WRAP));result.put("done",offset+length==size);call.resolve(result);
    }catch(Exception error){call.reject("Saved custom model is missing or damaged.",error);}}); }
    @PluginMethod public void clearRememberedModelFile(PluginCall call) { io.execute(()->{try {JSONObject descriptor=modelDescriptor();if(descriptor!=null&&!modelFile(descriptor.getString("slot")).delete()&&modelFile(descriptor.getString("slot")).exists())throw new IOException("Could not clear the saved model file.");call.resolve();}catch(Exception error){call.reject("Could not clear the saved model file.",error);}}); }
    @PluginMethod public void forgetRememberedModel(PluginCall call) { io.execute(()->{try {
        for(String slot:new String[]{"a","b"}){File file=modelFile(slot);if(file.exists()&&!file.delete())throw new IOException("Could not remove the saved model file.");}
        String previous=modelPreferences().getString("descriptor",null);
        if(!modelPreferences().edit().remove("descriptor").commit()){
            if(previous!=null)modelPreferences().edit().putString("descriptor",previous).commit();
            throw new IOException("Could not clear saved model settings.");
        }
        call.resolve();
    }catch(Exception error){call.reject("Could not remove the saved model.",error);}}); }
    @Override public void load() { enqueueShare(getActivity().getIntent()); }
    @Override protected void handleOnNewIntent(Intent intent) { enqueueShare(intent); }
    @PluginMethod public void chooseBatchPhotos(PluginCall call) {
        if(call.getBoolean("keepLocation",false)&&Build.VERSION.SDK_INT>=Build.VERSION_CODES.Q&&getPermissionState("mediaLocation")!=PermissionState.GRANTED){requestPermissionForAlias("mediaLocation",call,"batchLocationPermissionResult");return;}
        launchBatchPhotos(call);
    }
    @PermissionCallback private void batchLocationPermissionResult(PluginCall call) {if(call!=null)launchBatchPhotos(call);}
    private void launchForResult(PluginCall call, Intent intent, String callbackName, String errorMessage) {
        Activity activity = getActivity();
        if (activity == null) { call.reject(errorMessage); return; }
        activity.runOnUiThread(() -> {
            try { startActivityForResult(call, intent, callbackName); }
            catch (Exception error) { call.reject(errorMessage, error); }
        });
    }
    private void launchBatchPhotos(PluginCall call) {
        boolean browse=call.getBoolean("browse",false)||call.getBoolean("keepLocation",false);Intent intent=null;
        if(!browse&&Build.VERSION.SDK_INT>=Build.VERSION_CODES.TIRAMISU){
            intent=new Intent(MediaStore.ACTION_PICK_IMAGES);intent.setType("image/*");intent.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX,MediaStore.getPickImagesMaxLimit());
            if(intent.resolveActivity(getContext().getPackageManager())==null)browse=true;
        }else browse=true;
        if(browse){intent=new Intent(Intent.ACTION_OPEN_DOCUMENT);intent.addCategory(Intent.CATEGORY_OPENABLE);intent.setType("image/*");intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE,true);}
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        launchForResult(call,intent,"batchPhotosSelected","Could not open the photo picker.");
    }
    @ActivityCallback private void batchPhotosSelected(PluginCall call,ActivityResult result) {
        if(call==null)return;
        if(result.getResultCode()!=Activity.RESULT_OK||result.getData()==null){call.reject("Photo selection cancelled.","CANCELLED");return;}
        Intent data=result.getData();LinkedHashSet<Uri> uris=new LinkedHashSet<>();
        if(data.getClipData()!=null)for(int i=0;i<data.getClipData().getItemCount();i++){Uri uri=data.getClipData().getItemAt(i).getUri();if(uri!=null)uris.add(uri);}
        if(data.getData()!=null)uris.add(data.getData());
        io.execute(()->{try{JSArray photos=new JSArray();boolean keepLocation=call.getBoolean("keepLocation",false),canAccess=Build.VERSION.SDK_INT<Build.VERSION_CODES.Q||getPermissionState("mediaLocation")==PermissionState.GRANTED,locationUnavailable=false;for(Uri uri:uris){
            String type=getContext().getContentResolver().getType(uri);String name=displayName(uri,"photo.jpg");long size=-1;
            try(Cursor cursor=getContext().getContentResolver().query(uri,new String[]{OpenableColumns.SIZE},null,null,null)){if(cursor!=null&&cursor.moveToFirst()&&!cursor.isNull(0))size=cursor.getLong(0);}
            Uri source=uri;if(keepLocation&&Build.VERSION.SDK_INT>=Build.VERSION_CODES.Q){
                if(canAccess){try{Uri media=MediaStore.getMediaUri(getContext(),uri);if(media==null)throw new IOException("Original not available");Uri original=MediaStore.setRequireOriginal(media);try(android.os.ParcelFileDescriptor probe=getContext().getContentResolver().openFileDescriptor(original,"r")){if(probe==null)throw new IOException("Original not available");}source=original;}catch(Exception unavailable){locationUnavailable=true;}}
                else locationUnavailable=true;
            }
            JSObject photo=new JSObject();photo.put("uri",source.toString());photo.put("name",name);photo.put("type",type==null?"":type);photo.put("size",size);photos.put(photo);
        }JSObject output=new JSObject();output.put("photos",photos);output.put("locationUnavailable",locationUnavailable);call.resolve(output);}catch(Exception error){call.reject("Could not access the selected photos.",error);}});
    }
    @PluginMethod public void chooseFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        launchForResult(call, intent, "folderSelected", "Could not open the folder picker.");
    }
    @ActivityCallback private void folderSelected(PluginCall call, ActivityResult result) {
        if(call==null)return;
        if(result.getResultCode()!=Activity.RESULT_OK || result.getData()==null || result.getData().getData()==null) { call.reject("Folder selection cancelled.", "CANCELLED"); return; }
        Intent data=result.getData(); Uri tree=data.getData();
        io.execute(()->{try {
            int flags=data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            if((flags & Intent.FLAG_GRANT_WRITE_URI_PERMISSION)==0)throw new IOException("This folder is read only.");
            try { getContext().getContentResolver().takePersistableUriPermission(tree,flags); }
            catch(SecurityException ignored){ /* Session write grant still works when persistable grants are unsupported. */ }
            folders.add(tree.toString());
            Uri document=DocumentsContract.buildDocumentUriUsingTree(tree,DocumentsContract.getTreeDocumentId(tree));
            JSObject value=new JSObject(); value.put("uri",tree.toString());value.put("name",displayName(document,"Selected folder")); call.resolve(value);
        }catch(Exception error){call.reject("Could not access this folder.",error);}});
    }
    @PluginMethod public void createDocument(PluginCall call) {
        String name = call.getString("name"), type = call.getString("type");
        if (!ExportFilename.validateExportFilename(name, type, true)) { call.reject("Invalid save file name or type."); return; }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        intent.setType(type.toLowerCase(Locale.ROOT).trim());
        intent.putExtra(Intent.EXTRA_TITLE, name);
        launchForResult(call, intent, "documentCreated", "Could not open the save location picker.");
    }
    @ActivityCallback private void documentCreated(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            call.reject("Save location cancelled.", "CANCELLED"); return;
        }
        Uri uri = result.getData().getData();
        String fallback = call.getString("name", "photo.jpg");
        io.execute(() -> {
            try {
                documentCreated.add(uri.toString());
                JSObject value = new JSObject();
                value.put("uri", uri.toString());
                value.put("name", displayName(uri, fallback));
                call.resolve(value);
            } catch (Exception error) { call.reject("Could not create the save file.", error); }
        });
    }
    private Uri folder(PluginCall call) throws IOException {
        String value=call.getString("folder");
        if(value==null || !folders.contains(value))throw new IOException("Choose the folder again.");
        return Uri.parse(value);
    }
    private String filename(PluginCall call) throws IOException {
        String name=call.getString("name");
        if(name==null || name.isEmpty() || name.length()>240 || name.contains("/") || name.contains("\\") || name.equals(".") || name.equals(".."))throw new IOException("Invalid filename.");
        return name;
    }
    private JSObject find(Uri tree,String name) throws IOException {
        Uri children=DocumentsContract.buildChildDocumentsUriUsingTree(tree,DocumentsContract.getTreeDocumentId(tree));
        try(Cursor cursor=getContext().getContentResolver().query(children,new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID,DocumentsContract.Document.COLUMN_DISPLAY_NAME,DocumentsContract.Document.COLUMN_MIME_TYPE,DocumentsContract.Document.COLUMN_SIZE},null,null,null)) {
            if(cursor==null)throw new IOException("Could not read this folder.");
            while(cursor.moveToNext())if(name.equalsIgnoreCase(cursor.getString(1))) {
                JSObject entry=new JSObject();entry.put("exists",true);if(!cursor.isNull(3))entry.put("size",cursor.getLong(3));entry.put("name",cursor.getString(1));entry.put("directory",DocumentsContract.Document.MIME_TYPE_DIR.equals(cursor.getString(2)));entry.put("uri",DocumentsContract.buildDocumentUriUsingTree(tree,cursor.getString(0)).toString());return entry;
            }
        }
        JSObject entry=new JSObject();entry.put("exists",false);return entry;
    }
    @PluginMethod public void stat(PluginCall call) { io.execute(()->{try{call.resolve(find(folder(call),filename(call)));}catch(Exception error){call.reject("Could not read this folder.",error);}}); }
    @PluginMethod public void listPhotos(PluginCall call) { io.execute(()->{try {
        Uri tree=folder(call),children=DocumentsContract.buildChildDocumentsUriUsingTree(tree,DocumentsContract.getTreeDocumentId(tree));
        JSArray photos=new JSArray();
        String[] columns={DocumentsContract.Document.COLUMN_DOCUMENT_ID,DocumentsContract.Document.COLUMN_DISPLAY_NAME,DocumentsContract.Document.COLUMN_MIME_TYPE,DocumentsContract.Document.COLUMN_SIZE};
        try(Cursor cursor=getContext().getContentResolver().query(children,columns,null,null,null)) {
            if(cursor==null)throw new IOException("Could not list this folder.");
            while(cursor.moveToNext()) {
                String name=cursor.getString(1),type=cursor.getString(2);long size=cursor.isNull(3)?-1:cursor.getLong(3);
                if(DocumentsContract.Document.MIME_TYPE_DIR.equals(type)||name==null||!name.toLowerCase(Locale.ROOT).matches(".*\\.(jpe?g|png|heic|heif|dng|mp4|mov)$")||size>512L*1024*1024)continue;
                JSObject photo=new JSObject();photo.put("uri",DocumentsContract.buildDocumentUriUsingTree(tree,cursor.getString(0)).toString());photo.put("name",name);photo.put("type",type==null?"image/jpeg":type);photo.put("size",size);photos.put(photo);
            }
        }
        JSObject result=new JSObject();result.put("photos",photos);call.resolve(result);
    }catch(Exception error){call.reject("Could not list photos in this folder.",error);}}); }
    @PluginMethod public void create(PluginCall call) { io.execute(()->{try {
        Uri tree=folder(call);String name=filename(call);
        if(Boolean.TRUE.equals(find(tree,name).getBool("exists")))throw new IOException("Filename already exists. Please save again.");
        Uri parent=DocumentsContract.buildDocumentUriUsingTree(tree,DocumentsContract.getTreeDocumentId(tree));
        Uri document=DocumentsContract.createDocument(getContext().getContentResolver(),parent,name.toLowerCase(Locale.ROOT).endsWith(".zip")?"application/zip":name.toLowerCase(Locale.ROOT).endsWith(".png")?"image/png":name.toLowerCase(Locale.ROOT).endsWith(".json")?"application/json":name.toLowerCase(Locale.ROOT).endsWith(".mp4")?"video/mp4":"image/jpeg",name);
        if(document==null)throw new IOException("Could not create photo.");
        created.add(document.toString());JSObject value=new JSObject();value.put("uri",document.toString());value.put("name",displayName(document,name));call.resolve(value);
    }catch(Exception error){call.reject("Could not create a new photo.",error);}}); }
    @PluginMethod public void createBatchDownload(PluginCall call) { io.execute(()->{Uri uri=null;try {
        if(Build.VERSION.SDK_INT<Build.VERSION_CODES.Q){call.reject("Downloads requires a folder on this Android version.","UNAVAILABLE");return;}
        ContentValues values=new ContentValues();values.put(MediaStore.MediaColumns.DISPLAY_NAME,"clearwater-batch.zip");values.put(MediaStore.MediaColumns.MIME_TYPE,"application/zip");values.put(MediaStore.MediaColumns.RELATIVE_PATH,Environment.DIRECTORY_DOWNLOADS);values.put(MediaStore.MediaColumns.IS_PENDING,1);
        uri=getContext().getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI,values);if(uri==null)throw new IOException("Could not create download.");
        downloadCreated.add(uri.toString());JSObject result=new JSObject();result.put("uri",uri.toString());result.put("name",displayName(uri,"clearwater-batch.zip"));call.resolve(result);
    }catch(Exception error){if(uri!=null)deleteCapture(uri);call.reject("Could not create the ZIP download.",error);}}); }
    private final Object captureCreateLock = new Object();
    @PluginMethod public void createCapture(PluginCall call) { io.execute(()->{Uri uri=null;try { synchronized(captureCreateLock) {
        String name=call.getString("name"),type=call.getString("type");
        if(name==null||name.isEmpty()||name.length()>240||name.contains("/")||name.contains("\\")||name.equals(".")||name.equals(".."))throw new IOException("Invalid capture filename.");
        boolean video="video/mp4".equals(type);
        if(!video&&!("image/jpeg".equals(type)))throw new IOException("Only JPEG photos and MP4 videos can be saved.");
        String expectedExtension=video?".mp4":".jpg";
        if(!name.toLowerCase(Locale.ROOT).endsWith(expectedExtension))throw new IOException("Capture filename does not match its media type.");
        String relative=video?Environment.DIRECTORY_MOVIES+"/ClearWater":Environment.DIRECTORY_PICTURES+"/ClearWater";
        if(Build.VERSION.SDK_INT>=29) {
            Uri collection=video?MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY):MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            String requested=name; int suffix=0;
            while(true) {
                String candidate=suffix==0?requested:CaptureFilename.withCollisionSuffix(requested,suffix);
                boolean exists=false;
                try(Cursor cursor=getContext().getContentResolver().query(collection,new String[]{MediaStore.MediaColumns._ID},MediaStore.MediaColumns.DISPLAY_NAME+"=? AND "+MediaStore.MediaColumns.RELATIVE_PATH+"=?",new String[]{candidate,relative+"/"},null)) { exists=cursor!=null&&cursor.moveToFirst(); }
                if(!exists){name=candidate;break;}
                if(!requested.matches("(?i)CW_\\d{8}_\\d{6}(?:_\\d+)?\\.(?:jpg|mp4)"))throw new IOException("Filename already exists. Please save again.");
                suffix++;
                if(suffix>10000)throw new IOException("Could not choose an unused capture filename.");
            }
            ContentValues values=new ContentValues();values.put(MediaStore.MediaColumns.DISPLAY_NAME,name);values.put(MediaStore.MediaColumns.MIME_TYPE,type);values.put(MediaStore.MediaColumns.RELATIVE_PATH,relative);values.put(MediaStore.MediaColumns.IS_PENDING,1);
            uri=getContext().getContentResolver().insert(collection,values);
            if(uri==null)throw new IOException("Could not create a gallery capture.");
            captureCreated.add(uri.toString());
            JSObject result=new JSObject();result.put("uri",uri.toString());result.put("name",name);result.put("destination",relative+"/"+name);call.resolve(result);return;
        }
        File base=getContext().getExternalFilesDir(video?Environment.DIRECTORY_MOVIES:Environment.DIRECTORY_PICTURES);
        if(base==null)base=getContext().getFilesDir();
        File directory=new File(base,"ClearWater");if(!directory.isDirectory()&&!directory.mkdirs())throw new IOException("Could not prepare app-specific capture storage.");
        String requested=name; int suffix=0; File target;
        while(true){String candidate=suffix==0?requested:CaptureFilename.withCollisionSuffix(requested,suffix);target=new File(directory,candidate);if(target.createNewFile()){name=candidate;break;}if(!requested.matches("(?i)CW_\\d{8}_\\d{6}(?:_\\d+)?\\.(?:jpg|mp4)"))throw new IOException("Filename already exists. Please save again.");suffix++;if(suffix>10000)throw new IOException("Could not choose an unused capture filename.");}
        uri=Uri.fromFile(target);captureCreated.add(uri.toString());
        JSObject result=new JSObject();result.put("uri",uri.toString());result.put("name",name);result.put("destination",target.getAbsolutePath());call.resolve(result);
    }}catch(Exception error){if(uri!=null)deleteCapture(uri);call.reject("Could not create a camera capture.",error);}}); }
    @PluginMethod public void copyCameraCapture(PluginCall call) { io.execute(()->{Uri target=null;try {
        String targetValue=call.getString("uri"),sourceUri=call.getString("sourceUri");
        if(sourceUri==null||targetValue==null||!captureCreated.remove(targetValue))throw new IOException("Only a newly created gallery capture can receive a camera video.");
        target=Uri.parse(targetValue);
        try(OutputStream output="file".equals(target.getScheme())?new FileOutputStream(new File(target.getPath()),false):getContext().getContentResolver().openOutputStream(target,"wt")) {
            if(output==null)throw new IOException("Could not open the gallery capture.");
            ClearWaterCameraPlugin.copyOwnedVideoCapture(getContext(),sourceUri,output);
            output.flush();
        }
        if("content".equals(target.getScheme())){
            ContentValues values=new ContentValues();values.put(MediaStore.MediaColumns.IS_PENDING,0);
            if(getContext().getContentResolver().update(target,values,null,null)!=1)throw new IOException("Could not publish the gallery capture.");
        }
        if(!rememberCameraCapture(targetValue))throw new IOException("Could not save camera capture ownership.");
        call.resolve();
    }catch(Exception error){if(target!=null)deleteCapture(target);call.reject("Could not copy the camera video to the gallery.",error);}}); }
    @PluginMethod public void createGalleryExport(PluginCall call) { io.execute(()->{Uri uri=null;try { synchronized(captureCreateLock) {
        String name=call.getString("name"),type=call.getString("type");
        if(!ExportFilename.validateExportFilename(name,type,false))throw new IOException("Invalid export filename or type.");
        String mime=type.toLowerCase(Locale.ROOT).trim();
        boolean video="video/mp4".equals(mime);
        String relative=video?Environment.DIRECTORY_MOVIES+"/ClearWater":Environment.DIRECTORY_PICTURES+"/ClearWater";
        if(Build.VERSION.SDK_INT>=29) {
            Uri collection=video?MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY):MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            String requested=name; int suffix=0;
            while(true) {
                String candidate=ExportFilename.withNumberedSuffix(requested,suffix);
                boolean exists=false;
                try(Cursor cursor=getContext().getContentResolver().query(collection,new String[]{MediaStore.MediaColumns._ID},MediaStore.MediaColumns.DISPLAY_NAME+"=? AND "+MediaStore.MediaColumns.RELATIVE_PATH+"=?",new String[]{candidate,relative+"/"},null)) { exists=cursor!=null&&cursor.moveToFirst(); }
                if(!exists){name=candidate;break;}
                suffix++;
                if(suffix>10000)throw new IOException("Could not choose an unused export filename.");
            }
            ContentValues values=new ContentValues();values.put(MediaStore.MediaColumns.DISPLAY_NAME,name);values.put(MediaStore.MediaColumns.MIME_TYPE,mime);values.put(MediaStore.MediaColumns.RELATIVE_PATH,relative);values.put(MediaStore.MediaColumns.IS_PENDING,1);
            uri=getContext().getContentResolver().insert(collection,values);
            if(uri==null)throw new IOException("Could not create a gallery export.");
            galleryExportCreated.add(uri.toString());
            JSObject result=new JSObject();result.put("uri",uri.toString());result.put("name",name);result.put("destination",relative+"/"+name);call.resolve(result);return;
        }
        File directory=legacyCaptureDirectory(video);if(!directory.isDirectory()&&!directory.mkdirs())throw new IOException("Could not prepare gallery storage.");
        String requested=name; int suffix=0; File target;
        while(true){String candidate=ExportFilename.withNumberedSuffix(requested,suffix);target=new File(directory,candidate);if(target.createNewFile()){name=candidate;break;}suffix++;if(suffix>10000)throw new IOException("Could not choose an unused export filename.");}
        uri=Uri.fromFile(target);galleryExportCreated.add(uri.toString());
        JSObject result=new JSObject();result.put("uri",uri.toString());result.put("name",name);result.put("destination",target.getAbsolutePath());call.resolve(result);
    }}catch(Exception error){if(uri!=null)deleteCapture(uri);call.reject("Could not save to gallery.",error);}}); }
    @PluginMethod public void discardDocument(PluginCall call) { io.execute(() -> {
        String value = call.getString("uri");
        if (value != null && documentCreated.remove(value)) {
            deleteDocument(Uri.parse(value));
        }
        call.resolve();
    }); }
    private OutputStream openContentOutput(Uri uri) throws IOException {
        try {
            return getContext().getContentResolver().openOutputStream(uri, "wt");
        } catch (IllegalArgumentException | UnsupportedOperationException unsupportedMode) {
            return getContext().getContentResolver().openOutputStream(uri, "w");
        }
    }
    @PluginMethod public void beginWrite(PluginCall call) { io.execute(()->{try {
        String value=call.getString("uri");
        boolean isCapture=captureCreated.remove(value);
        boolean isDownload=downloadCreated.remove(value);
        boolean isGalleryExport=galleryExportCreated.remove(value);
        boolean isDocument=documentCreated.remove(value);
        boolean isFolderFile=created.remove(value);
        if(!isCapture&&!isDownload&&!isGalleryExport&&!isDocument&&!isFolderFile)throw new IOException("Only newly created photos can be written.");
        Uri uri=Uri.parse(value);boolean mediaStore=(isCapture||isDownload||isGalleryExport)&&"content".equals(uri.getScheme());OutputStream stream;
        try {stream="file".equals(uri.getScheme())?new FileOutputStream(new File(uri.getPath()),false):openContentOutput(uri);if(stream==null)throw new IOException("Could not open new photo.");}
        catch(Exception error){if(isCapture||isDownload||isGalleryExport)deleteCapture(uri);else deleteDocument(uri);throw error;}
        String fallbackName=isDownload?"clearwater-batch.zip":displayName(uri,"photo.jpg");
        String id=UUID.randomUUID().toString();writes.put(id,new WriteSession(uri,stream,mediaStore,isCapture,fallbackName));JSObject result=new JSObject();result.put("id",id);call.resolve(result);
    }catch(Exception error){call.reject("Could not open new photo for writing.",error);}}); }
    @PluginMethod public void beginCameraUpdate(PluginCall call) { io.execute(()->{File stage=null,backup=null;try {
        String value=call.getString("uri");if(value==null||!ownsCameraCapture(value))throw new IOException("This camera photo is not owned by ClearWater.");
        Uri uri=Uri.parse(value);if(!("content".equals(uri.getScheme())&&"media".equals(uri.getAuthority()))&&!("file".equals(uri.getScheme())&&isLegacyCaptureFile(new File(uri.getPath()))))throw new IOException("Invalid camera photo URI.");
        File dir=new File(getContext().getCacheDir(),"camera-updates");if(!dir.isDirectory()&&!dir.mkdirs())throw new IOException("Could not prepare camera photo update.");
        String id=UUID.randomUUID().toString();stage=new File(dir,id+".stage");backup=new File(dir,id+".backup");
        try(InputStream input="file".equals(uri.getScheme())?new FileInputStream(new File(uri.getPath())):getContext().getContentResolver().openInputStream(uri);OutputStream output=new FileOutputStream(backup)) {
            if(input==null)throw new IOException("Could not read the current camera photo.");byte[] buffer=new byte[65536];int count;while((count=input.read(buffer))!=-1)output.write(buffer,0,count);
        }
        OutputStream stream=new FileOutputStream(stage);writes.put(id,new WriteSession(uri,stream,false,false,true,stage,backup,"camera-update"));JSObject result=new JSObject();result.put("id",id);call.resolve(result);
    }catch(Exception error){if(stage!=null)stage.delete();if(backup!=null)backup.delete();call.reject("Could not prepare camera photo update.",error);}}); }
    @PluginMethod public void writeChunk(PluginCall call) { io.execute(()->{try {
        WriteSession session=writes.get(call.getString("id"));String data=call.getString("data");
        if(session==null || data==null || data.length()>350000)throw new IOException("Invalid write session or chunk.");
        session.stream.write(Base64.decode(data,Base64.NO_WRAP));call.resolve();
    }catch(Exception error){WriteSession session=writes.remove(call.getString("id"));if(session!=null)cleanupWrite(session);call.reject("Could not write photo.",error);}}); }
    @PluginMethod public void finishWrite(PluginCall call) { io.execute(()->{
        WriteSession session=writes.remove(call.getString("id"));if(session==null){call.reject("Write session is closed.");return;}
        boolean abort=call.getBoolean("abort",false);
        try {session.stream.close();if(session.cameraUpdate){if(!abort)commitCameraUpdate(session);cleanupCameraUpdate(session);}else if(abort)deleteWriteTarget(session);else if(session.mediaStore){ContentValues values=new ContentValues();values.put(MediaStore.MediaColumns.IS_PENDING,0);if(getContext().getContentResolver().update(session.uri,values,null,null)!=1)throw new IOException("Could not publish the gallery capture.");}if(!abort&&session.cameraCapture&&!rememberCameraCapture(session.uri.toString()))throw new IOException("Could not save camera capture ownership.");JSObject result=new JSObject();if(!abort&&!session.cameraUpdate&&!session.cameraCapture)result.put("name",displayName(session.uri,session.fallbackName));call.resolve(result);}
        catch(Exception error){if(session.cameraUpdate)cleanupCameraUpdate(session);else deleteWriteTarget(session);call.reject("Could not finish saving photo.",error);}
    }); }
    private void copyToUri(File source,Uri target) throws IOException {
        try(InputStream input=new FileInputStream(source);OutputStream output="file".equals(target.getScheme())?new FileOutputStream(new File(target.getPath()),false):getContext().getContentResolver().openOutputStream(target,"wt")) {
            if(output==null)throw new IOException("Could not open the camera photo.");byte[] buffer=new byte[65536];int count;while((count=input.read(buffer))!=-1)output.write(buffer,0,count);output.flush();
        }
    }
    private void commitCameraUpdate(WriteSession session) throws IOException {
        if(session.stageFile==null||!session.stageFile.isFile()||session.stageFile.length()==0)throw new IOException("The updated camera photo is empty.");
        try {copyToUri(session.stageFile,session.uri);if("content".equals(session.uri.getScheme())){ContentValues modified=new ContentValues();modified.put(MediaStore.MediaColumns.DATE_MODIFIED,System.currentTimeMillis()/1000);getContext().getContentResolver().update(session.uri,modified,null,null);getContext().getContentResolver().notifyChange(session.uri,null);}}
        catch(Exception error) {
            try {copyToUri(session.backupFile,session.uri);}catch(Exception rollback){error.addSuppressed(rollback);}
            if(error instanceof IOException)throw (IOException)error;throw new IOException("Could not replace the camera photo.",error);
        }
    }
    private void cleanupCameraUpdate(WriteSession session) {if(session.stageFile!=null)session.stageFile.delete();if(session.backupFile!=null)session.backupFile.delete();}
    private File legacyCaptureDirectory(boolean video) {
        File base=getContext().getExternalFilesDir(video?Environment.DIRECTORY_MOVIES:Environment.DIRECTORY_PICTURES);
        if(base==null)base=getContext().getFilesDir();
        return new File(base,"ClearWater");
    }
    private boolean isLegacyCaptureFile(File file) {
        try {
            String path=file.getCanonicalPath(),name=file.getName();
            if(!name.matches("(?i)(?:ClearWater_\\d{8}T\\d{6}Z_[0-9a-f-]{36}(?:_\\d+)?\\.(?:jpg|mp4)|CW_\\d{8}_\\d{6}(?:_\\d+)?\\.(?:jpg|mp4)|clearwater-camera-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.jpg)"))return false;
            for(boolean video:new boolean[]{false,true})if(file.getCanonicalFile().getParentFile().equals(legacyCaptureDirectory(video).getCanonicalFile()))return true;
        } catch(Exception ignored) {}
        return false;
    }
    private String probeSource(Uri uri) {
        try {
            String scheme=uri.getScheme();
            if("file".equals(scheme)) {
                File file=new File(uri.getPath());if(!isLegacyCaptureFile(file))return "unavailable";
                return file.isFile()?"present":"missing";
            }
            if(!"content".equals(scheme))return "unavailable";
            boolean media="media".equals(uri.getAuthority())&&Build.VERSION.SDK_INT>=30;
            Cursor cursor=null;
            try {
                String[] columns=media?new String[]{MediaStore.MediaColumns._ID,MediaStore.MediaColumns.IS_TRASHED}:new String[]{OpenableColumns.DISPLAY_NAME,OpenableColumns.SIZE};
                if(media){Bundle args=new Bundle();args.putInt(MediaStore.QUERY_ARG_MATCH_TRASHED,MediaStore.MATCH_INCLUDE);args.putInt(MediaStore.QUERY_ARG_MATCH_PENDING,MediaStore.MATCH_INCLUDE);cursor=getContext().getContentResolver().query(uri,columns,args,null);}
                else cursor=getContext().getContentResolver().query(uri,columns,null,null,null);
            } catch(Exception unsupportedColumn) {
                if(media)return "unavailable"; // Never mistake a hidden trash row for permanent deletion.
                cursor=getContext().getContentResolver().query(uri,new String[]{"_id"},null,null,null);
            }
            if(cursor==null)return "unavailable";
            try {
                if(!cursor.moveToFirst())return "missing";
                int trashed=cursor.getColumnIndex(MediaStore.MediaColumns.IS_TRASHED);
                if(trashed>=0&&!cursor.isNull(trashed)&&cursor.getInt(trashed)!=0)return "trashed";
                return "present";
            } finally {cursor.close();}
        } catch(Exception error) {return "unavailable";}
    }
    @PluginMethod public void probeAndroidSources(PluginCall call) { io.execute(()->{
        try {
            JSArray input=call.getArray("uris");if(input==null)throw new IOException("Missing source URIs.");
            JSObject states=new JSObject();for(int i=0;i<input.length();i++)try{String value=input.getString(i);if(value==null||value.isEmpty())continue;states.put(value,value.length()>8192?"unavailable":probeSource(Uri.parse(value)));}catch(Exception invalidEntry){/* Keep malformed entries isolated from the rest of the batch. */}
            JSObject result=new JSObject();result.put("states",states);call.resolve(result);
        } catch(Exception error) {call.reject("Could not inspect photo sources.",error);}
    }); }
    @PluginMethod public void deleteCameraCapture(PluginCall call) { io.execute(()->{
        String value=call.getString("uri");try {
            if(value==null||!ownsCameraCapture(value))throw new IOException("This camera photo is not owned by ClearWater.");
            Uri uri=Uri.parse(value);String scheme=uri.getScheme();
            if("file".equals(scheme)) {
                File file=new File(uri.getPath());if(!isLegacyCaptureFile(file))throw new IOException("Invalid camera photo path.");
                if(file.exists()&&!file.delete())throw new IOException("Could not delete the camera photo.");
            } else if("content".equals(scheme)&&"media".equals(uri.getAuthority())) {
                int deleted=getContext().getContentResolver().delete(uri,null,null);
                if(deleted==0&&!"missing".equals(probeSource(uri)))throw new IOException("Could not delete the camera photo.");
            } else throw new IOException("Invalid camera photo URI.");
            if(!forgetCameraCapture(value))throw new IOException("Could not clear camera photo ownership.");
            call.resolve();
        } catch(Exception error) {call.reject("Could not delete this camera photo.",error);}
    }); }
    private void deleteDocument(Uri uri){try{DocumentsContract.deleteDocument(getContext().getContentResolver(),uri);}catch(Exception ignored){}}
    private void deleteCapture(Uri uri){try{if("content".equals(uri.getScheme()))getContext().getContentResolver().delete(uri,null,null);else if("file".equals(uri.getScheme()))new File(uri.getPath()).delete();}catch(Exception ignored){}}
    private void deleteWriteTarget(WriteSession session){if(session.mediaStore||"file".equals(session.uri.getScheme()))deleteCapture(session.uri);else deleteDocument(session.uri);}
    private void cleanupWrite(WriteSession session){try{session.stream.close();}catch(Exception ignored){}if(session.cameraUpdate)cleanupCameraUpdate(session);else deleteWriteTarget(session);}
    private String displayName(Uri uri,String fallback) {
        try(Cursor cursor=getContext().getContentResolver().query(uri,new String[]{OpenableColumns.DISPLAY_NAME},null,null,null)){if(cursor!=null && cursor.moveToFirst()){String value=cursor.getString(0);if(value!=null&&!value.isEmpty())return value;}}catch(Exception ignored){}return fallback;
    }
    @SuppressWarnings("deprecation") private void enqueueShare(Intent intent) {
        if(intent==null || !(Intent.ACTION_SEND.equals(intent.getAction()) || Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())))return;
        List<Uri> uris=new ArrayList<>();
        if(Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())){ArrayList<Uri> items=intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);if(items!=null)uris.addAll(items);}
        else {Uri uri=intent.getParcelableExtra(Intent.EXTRA_STREAM);if(uri!=null)uris.add(uri);}
        if(uris.isEmpty() && intent.getClipData()!=null)for(int i=0;i<intent.getClipData().getItemCount();i++)uris.add(intent.getClipData().getItemAt(i).getUri());
        io.execute(()->{
            for(Uri uri:uris.subList(0,Math.min(uris.size(),50)))try{copyShare(uri);}catch(Exception error){Log.w("ClearWaterFiles","share import failed",error);String raw=error.getMessage()==null?"":error.getMessage();shareError=raw.startsWith("cw-limit/")?raw:"Some shared files could not be imported. Maximum file size: 512 MB.";}
            notifyListeners("sharesAvailable",new JSObject(),true);
        });
    }
    private boolean isVideoName(String name) {return name.toLowerCase(Locale.ROOT).matches(".*\\.(mp4|mov)$");}
    private void copyShare(Uri uri) throws IOException {
        if(uri==null || !"content".equals(uri.getScheme()))throw new IOException("Invalid shared photo.");
        String name=displayName(uri,"photo.jpg").replaceAll("[\\\\/\\p{Cntrl}]","_");
        String type=getContext().getContentResolver().getType(uri);
        if(!name.toLowerCase(Locale.ROOT).matches(".*\\.(jpe?g|png|heic|heif|dng|mp4|mov)$"))throw new IOException("Unsupported image.");
        String id=UUID.randomUUID().toString();File dir=new File(getContext().getCacheDir(),"shared-photos");if(!dir.isDirectory()&&!dir.mkdirs())throw new IOException("No cache space.");
        File file=new File(dir,id);
        try(InputStream input=getContext().getContentResolver().openInputStream(uri);OutputStream output=new FileOutputStream(file)) {
            if(input==null)throw new IOException("Cannot read photo.");
            byte[] buffer=new byte[65536];long total=0;int count;
            while((count=input.read(buffer))!=-1){total+=count;if(total>512L*1024*1024){String code=isVideoName(name)?"too-large":"photo-too-large";throw new IOException("cw-limit/"+code+"/bytes/"+total+"/"+(512L*1024*1024));}output.write(buffer,0,count);}
        }catch(Exception error){file.delete();if(error instanceof IOException io&&io.getMessage()!=null&&io.getMessage().startsWith("cw-limit/"))throw io;Log.w("ClearWaterFiles","shared file rejected",error);throw new IOException(error);}
        sharedFiles.put(id,file);JSObject photo=new JSObject();photo.put("id",id);photo.put("path",file.getAbsolutePath());photo.put("name",name);photo.put("type",type==null?"image/jpeg":type);shares.add(photo);
    }
    @PluginMethod public void drainShares(PluginCall call) {io.execute(()->{JSObject result=new JSObject();result.put("photos",new JSArray(shares));shares.clear();if(shareError!=null){result.put("error",shareError);shareError=null;}call.resolve(result);});}
    @PluginMethod public void releaseShare(PluginCall call) {io.execute(()->{File file=sharedFiles.remove(call.getString("id"));if(file!=null)file.delete();call.resolve();});}
    @Override protected void handleOnDestroy() {io.execute(()->{for(WriteSession session:writes.values())cleanupWrite(session);writes.clear();for(String uri:captureCreated)deleteCapture(Uri.parse(uri));captureCreated.clear();for(String uri:downloadCreated)deleteCapture(Uri.parse(uri));downloadCreated.clear();for(String uri:galleryExportCreated)deleteCapture(Uri.parse(uri));galleryExportCreated.clear();for(String uri:documentCreated)deleteDocument(Uri.parse(uri));documentCreated.clear();for(ModelWriteSession session:modelWrites.values())try{session.atomic.failWrite(session.stream);}catch(Exception ignored){}modelWrites.clear();});io.shutdown();}
}
