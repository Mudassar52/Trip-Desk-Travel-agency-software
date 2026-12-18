const {Worker,MessageChannel,receiveMessageOnPort}=require('node:worker_threads');
let db;
function connect(config){
 const {port1,port2}=new MessageChannel();
 const worker=new Worker(require.resolve('./worker'),{workerData:{config,port:port2},transferList:[port2]});
 worker.unref();port1.unref();
 let depth=0,failed=false;
 function query(sql,params=[]){
  if(failed)throw Error('Server database unavailable. Restart the service.');
  const signal=new SharedArrayBuffer(4);
  port1.postMessage({signal,sql,params});
  if(Atomics.wait(new Int32Array(signal),0,0,30000)==='timed-out'){
    failed=true;worker.terminate();throw Error('Server database timeout. Verify before resubmitting.');
  }
  const r=receiveMessageOnPort(port1).message;
  if(r.error){
   if(process.env.AGENCY_TEST_SQL)console.error(r.error,sql.slice(0,450));
   if(r.code==='23503' && /^\s*DELETE\b/i.test(sql))throw Object.assign(Error('This record is linked to other entries and cannot be deleted.'),{code:r.code});
   throw Object.assign(Error(r.code==='23505'?'That record already exists.':'Database operation failed.'),{code:r.code||'DATABASE'});
  }
  return r;
 }
 const columns=query("select table_name,column_name,is_nullable from information_schema.columns where table_schema='agency'").rows;
 if(!columns.length)throw Error('Run PostgreSQL migrations first.');
 const ids=new Set(columns.filter(c=>c.column_name==='id').map(c=>c.table_name));
 function transaction(fn){
  return (...args)=>{
   const label='p'+depth;
   query(depth?'SAVEPOINT '+label:'BEGIN');
   depth++;
   try{
    const result=fn(...args);
    if(result?.then)throw Error('Asynchronous database transaction not supported.');
    query(depth===1?'COMMIT':'RELEASE SAVEPOINT '+label);return result;
   }catch(e){query(depth===1?'ROLLBACK':'ROLLBACK TO SAVEPOINT '+label);throw e;}
   finally{depth--;}
  };
 }
 function prepare(source){
  function run(args){
    let sql=source.trim().replace(/;$/,'');
    if(/^pragma table_info/i.test(sql)){
      const tab=sql.match(/table_info\(['"]?(\w+)/i)[1];
      return {rows:columns.filter(c=>c.table_name===tab).map(c=>({name:c.column_name,notnull:c.is_nullable==='NO'}))};
    }
    const params=[],indexes=new Map();
    let i=0;
    sql=sql.replace(/total_changes\(\)/gi,"(SELECT version FROM agency.revisions)");
    sql=sql.replace(/'(?:[^']|'')*'|--[^\n]*|@[A-Za-z_]\w*|\?/g,key=>{
      if(key.startsWith("'")||key.startsWith('--'))return key;
      if(key!=='?'&&indexes.has(key))return indexes.get(key);
      const v=key==='?'?args[i++]:args[0]?.[key.slice(1)];
      params.push(typeof v==='boolean'?Number(v):v);
      const ref='$'+params.length;indexes.set(key,ref);return ref;
    });
    const ignore=/^INSERT OR IGNORE/i.test(sql);
    sql=sql.replace(/^INSERT OR IGNORE/i,'INSERT')
      .replace(/(\$\d+) IS NULL/gi,'$1::text IS NULL')
      .replace(/\bCOLLATE NOCASE/gi,'').replace(/\bLIKE\b/gi,'ILIKE')
      // Pakistan business dates only. Preserve UTC audit stamps and stored date strings.
      .replace(/\bdate\('now'/gi, "agency.day(to_char(now() AT TIME ZONE 'Asia/Karachi','YYYY-MM-DD')")
      .replace(/\bdate\(/gi,'agency.day(').replace(/\bdatetime\(/gi,'agency.stamp(')
      .replace(/\btime\('now'\)/gi,"to_char(now(),'HH24:MI:SS')")
      .replace(/\bifnull\(/gi,'COALESCE(')
      .replace(/\bgroup_concat\(([^(),]+)\)/gi,"string_agg($1::text,',')")
      .replace(/\b([a-z_]+\.)?rowid\b/gi,'$1id')
      .replace(/\bAS\s+([a-z_]+[A-Z]\w*)\b/g,'AS "$1"');
    if(ignore)sql+=' ON CONFLICT DO NOTHING';
    const table=sql.match(/^INSERT INTO\s+(\w+)/i)?.[1];
    if(ids.has(table)&&!sql.match(/\bRETURNING\b/i))sql+=' RETURNING id';
    const out=query(sql,params);
    return out;
  }
  return {all:(...a)=>run(a).rows,get:(...a)=>run(a).rows[0],run(...a){const r=run(a);return {changes:r.count,lastInsertRowid:r.rows[0]?.id};},
    iterate:(...a)=>run(a).rows.values(),pluck(){return {get:(...a)=>Object.values(run(a).rows[0]||{})[0],all:(...a)=>run(a).rows.map(r=>Object.values(r)[0])}}};
 }
 db={prepare,transaction,exec:sql=>query(sql),get inTransaction(){return !!depth},close:()=>worker.terminate()};
 return db;
}
module.exports={connect,getDb:()=>db,closeDatabase:()=>db?.close()};
