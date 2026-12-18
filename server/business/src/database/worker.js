// The legacy synchronous domain services share one ordered PostgreSQL connection per server process.
const {workerData}=require('node:worker_threads');
const {Client,types}=require('pg');
for(const oid of [20,1700])types.setTypeParser(oid,Number);
const client=new Client({...workerData.config,statement_timeout:20000,connectionTimeoutMillis:7000});
client.on('error',()=>process.exit(1));
const {port}=workerData;
const ready=client.connect().then(()=>client.query("SET search_path=agency; SET TIME ZONE 'UTC'")).catch(e=>({failure:e.message}));
port.on('message',async({signal,sql,params})=>{
  const lock=new Int32Array(signal);
  try{
    const state=await ready;if(state.failure)throw Error(state.failure);
    const r=await client.query(sql,params);
    port.postMessage({rows:r.rows,count:r.rowCount});
  }catch(e){port.postMessage({error:e.message,code:e.code});}
  finally{Atomics.store(lock,0,1);Atomics.notify(lock,0);}
});
