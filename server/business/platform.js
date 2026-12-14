const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const context=new (require('node:async_hooks').AsyncLocalStorage)();
const handlers=new Map();
const root=path.resolve(process.env.AGENCY_DATA||'agency-files');
const app={getPath:key=>key==='temp'?os.tmpdir():root,getVersion:()=>require('../package.json').version};
const ipcMain={handle(key,fn){if(handlers.has(key))throw Error('Duplicate '+key);handlers.set(key,fn);}};
const name=s=>path.basename(String(s||'file')).replace(/[^a-zA-Z0-9. _-]/g,'_').replace(/^\.+/,'')||'file';
function temp(c){return c.tmp ||= fs.mkdtempSync(path.join(os.tmpdir(),'agency-'));}
const dialog={
 showOpenDialog(){
  const c=context.getStore();
  const filePaths=c.uploads.map((f,i)=>{
   const dir=path.join(temp(c),String(i));fs.mkdirSync(dir);
   const p=path.join(dir,name(f.name));fs.writeFileSync(p,Buffer.from(f.data,'base64'));return p;
  });
  return {canceled:!filePaths.length,filePaths};
 },
 showSaveDialog(opts){
  const c=context.getStore();c.download=path.join(temp(c),name(opts.defaultPath));return {canceled:false,filePath:c.download};
 }
};
const shell={openPath(p){
 const actual=fs.realpathSync(p);
 if(!['storage/documents','scans'].some(d=>actual.startsWith(path.join(root,d)+path.sep)))throw Error('File outside agency storage.');
 context.getStore().download=actual;return '';
},openExternal(){throw Error('Use server email settings.')}};
module.exports={ipcMain,context,handlers,app,root,dialog,shell};
