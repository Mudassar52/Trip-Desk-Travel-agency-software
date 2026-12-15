const fs=require('node:fs'), path=require('node:path'), os=require('node:os'), crypto=require('node:crypto');
const {pipeline}=require('node:stream/promises');
const {ZipFile}=require('yazl');
const {backupDatabase}=require('./backup');
const digest=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const magic=Buffer.from('TD01');

function keyBytes(value){
  const key=Buffer.from(value||'','base64');
  if(key.length!==32) throw Error('Set CLOUD_BACKUP_KEY to 32 random bytes encoded as base64.');
  return key;
}
async function unseal(input,output,key){
  const size=fs.statSync(input).size;
  if(size<=32) throw Error('Incomplete backup.');
  const h=Buffer.alloc(16),tag=Buffer.alloc(16),fd=fs.openSync(input,'r');
  try{fs.readSync(fd,h,0,16,0);fs.readSync(fd,tag,0,16,size-16);}finally{fs.closeSync(fd);}
  if(!h.subarray(0,4).equals(magic)) throw Error('Unknown backup format.');
  const decipher=crypto.createDecipheriv('aes-256-gcm',key,h.subarray(4));
  decipher.setAuthTag(tag);
  const tmp=output+'.'+crypto.randomUUID()+'.partial';
  try{
    await pipeline(fs.createReadStream(input,{start:16,end:size-17}),decipher,fs.createWriteStream(tmp,{mode:0o600,flags:'wx'}));
    fs.linkSync(tmp,output);
  }finally{fs.rmSync(tmp,{force:true});}
}
async function pack(dir,dump,root,db,storage,key){
  const zip=new ZipFile();
  zip.addFile(dump,'database.dump',{compress:false});
  const add=(folder,relative)=>{
    if(!fs.existsSync(folder)) return;
    for(const item of fs.readdirSync(folder,{withFileTypes:true})){
      const file=path.join(folder,item.name),name=relative+'/'+item.name;
      if(item.isDirectory()) add(file,name);
      else if(item.isFile()) zip.addFile(file,name);
      else throw Error('Unsupported file in agency storage.');
    }
  };
  add(root,'agency-files');
  const docs=(await db.query('SELECT storage_key,sha256 FROM public.documents WHERE deleted_at IS NULL ORDER BY id')).rows;
  for(const [i,doc] of docs.entries()){
    if(!/^[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9-]{36}$/i.test(doc.storage_key)) throw Error('Invalid document key.');
    const bytes=await storage.get(doc.storage_key);
    if(digest(bytes)!==doc.sha256) throw Error('Document failed verification.');
    const file=path.join(dir,'doc-'+i);
    fs.writeFileSync(file,bytes,{mode:0o600});
    zip.addFile(file,'documents/'+doc.storage_key,{compress:false});
  }
  const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv);
  const output=path.join(dir,'backup.td');
  fs.writeFileSync(output,Buffer.concat([magic,iv]),{mode:0o600});
  zip.on('error',e=>zip.outputStream.destroy(e));
  const done=pipeline(zip.outputStream,cipher,fs.createWriteStream(output,{flags:'a'}));
  zip.end();
  await done;
  fs.appendFileSync(output,cipher.getAuthTag());
  return output;
}
async function checksum(stream){
  const hash=crypto.createHash('sha256');
  for await(const chunk of stream)hash.update(chunk);
  return hash.digest('hex');
}
function remoteStore(config,bucket){
  const sdk=require('@aws-sdk/client-s3');
  const client=new sdk.S3Client({region:config.region,endpoint:config.endpoint||undefined,forcePathStyle:config.forcePathStyle,
    credentials:{accessKeyId:config.accessKeyId,secretAccessKey:config.secretAccessKey},requestChecksumCalculation:'WHEN_REQUIRED'});
  const get=Key=>client.send(new sdk.GetObjectCommand({Bucket:bucket,Key}));
  const put=(Key,Body,ContentLength)=>client.send(new sdk.PutObjectCommand({Bucket:bucket,Key,Body,ContentLength}));
  return {
    async marker(name){
      try{return JSON.parse(await (await get(name)).Body.transformToString());}
      catch(e){if(e.name==='NoSuchKey'||e.$metadata?.httpStatusCode===404)return null;throw e;}
    },
    async upload(name,file){
      const size=fs.statSync(file).size;
      if(size>5*1024**3)throw Error('Archive exceeds 5 GiB.');
      const expected=await checksum(fs.createReadStream(file));
      await put(name,fs.createReadStream(file),size);
      const actual=await checksum((await get(name)).Body);
      if(expected!==actual)throw Error('Cloud verification failed.');
      return {name,bytes:size,sha256:expected};
    },
    async mark(name,item){const bytes=Buffer.from(JSON.stringify(item));await put(name,bytes,bytes.length);}
  };
}
function createCloudBackup({config,pool,storage,root,env=process.env,remote,now=()=>new Date(),dump=backupDatabase}){
  const enabled=env.CLOUD_BACKUP_ENABLED==='true';
  const hour=Number(env.CLOUD_BACKUP_HOUR_UTC??21);
  const prefix=env.CLOUD_BACKUP_PREFIX||'trip-desk';
  let key,problem='',running=false,last=null,error='';
  try{
    if(!Number.isInteger(hour)||hour<0||hour>23||!/^[\w-]{1,80}$/.test(prefix))throw Error('Check the backup hour and prefix.');
    if(!remote && env.CLOUD_BACKUP_BUCKET && env.CLOUD_BACKUP_BUCKET===config.s3?.bucket)throw Error('Use a separate backup bucket.');
    if(!remote&&(!env.CLOUD_BACKUP_BUCKET||!config.s3))throw Error('Configure CLOUD_BACKUP_BUCKET and server S3 access.');
    key=keyBytes(env.CLOUD_BACKUP_KEY);
    if(!remote)remote=remoteStore(config.s3,env.CLOUD_BACKUP_BUCKET);
  }catch(e){problem=e.message;}
  const status=()=>({enabled,ready:!problem,running,hour,last,error:error||problem});
  async function run(manual=false){
    if(problem||running||(!enabled&&!manual))return status();
    running=true;
    let db,dir,locked=false,phase='database lock';
    try{
      db=await pool.connect();
      locked=(await db.query('SELECT pg_try_advisory_lock(7301002) AS locked')).rows[0].locked;
      if(!locked)throw Error('Already running');
      const at=now();
      const due=new Date(at);due.setUTCHours(hour,0,0,0);
      if(due>at)due.setUTCDate(due.getUTCDate()-1);
      const marker=prefix+'/daily/'+due.toISOString().slice(0,10)+'.json';
      phase='cloud schedule check';
      const existing=manual?null:await remote.marker(marker);
      if(existing){
        if(typeof existing.at!=='string'||typeof existing.name!=='string'||!Number.isSafeInteger(existing.bytes))throw Error('Invalid schedule marker.');
        if(!last||existing.at>last.at)last=existing;
      }else{
        phase='PostgreSQL dump and verification';
        dir=fs.mkdtempSync(path.join(os.tmpdir(),'trip-desk-'));
        const result=await dump({url:config.databaseUrl,dir});
        phase='document collection and encryption';
        const file=await pack(dir,result.file,root,db,storage,key);
        phase='cloud upload and read-back';
        const object=await remote.upload(prefix+'/archives/'+at.toISOString().replace(/[:.]/g,'-')+'-'+crypto.randomUUID()+'.td',file);
        last={...object,at:at.toISOString()};
        if(!manual)await remote.mark(marker,last);
      }
      error='';
    }catch{error='Backup failed during '+phase+'. Check server setup and available storage.';}
    finally{
      if(db){
        let discard=false;
        if(locked)try{await db.query('SELECT pg_advisory_unlock(7301002)');}catch{discard=true;}
        db.release(discard);
      }
      if(dir)try{fs.rmSync(dir,{recursive:true,force:true});}catch{error='Server temporary folder cleanup failed.';}
      running=false;
    }
    return status();
  }
  function start(){
    if(!enabled||problem)return;
    const tick=()=>run().catch(()=>console.error('Cloud backup failed.'));
    setTimeout(tick,3000).unref();
    setInterval(tick,15*60000).unref();
  }
  return {status,run,start};
}
module.exports={createCloudBackup,unseal,keyBytes,remoteStore};
