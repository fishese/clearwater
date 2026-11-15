const {createFileIO} = require('./io.cjs');
async function installFileIO({ipcMain, dialog, window}) {
  const files = await createFileIO();
  let pending=0, tail=Promise.resolve();
  ipcMain.handle('clearwater:files', async(event, action, args)=>{
    if (event.sender.id !== window.webContents.id || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== 'clearwater://app/desktop-feasibility.html') throw Error('Unauthorized file request.');
    if (pending>=4) throw Error('File I/O queue is full.');
    pending++;
    const operation=tail.then(async()=>{
      if (action === 'pickSource') {
      const selection = await dialog.showOpenDialog(window,{properties:['openFile'],filters:[{name:'SDR video',extensions:['mp4','mov']}]});
      return selection.canceled ? null : files.openSource(selection.filePaths[0]);
      }
      if (!['read','createOutput','write','finalize','cancel','closeSource'].includes(action)) throw Error('Unknown file operation.');
      return files[action](args);
    });
    tail=operation.catch(()=>{});
    try{return await operation;}finally{pending--;}
  });
  window.on('closed',()=>{ipcMain.removeHandler('clearwater:files');void files.close();});
  return files;
}
module.exports = {installFileIO};
