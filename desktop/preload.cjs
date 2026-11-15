const {contextBridge, ipcRenderer} = require('electron');
contextBridge.exposeInMainWorld('desktopFiles', Object.freeze({invoke:(action,args)=>ipcRenderer.invoke('clearwater:files', action,args)}));
