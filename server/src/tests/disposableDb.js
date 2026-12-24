// Migrations create the named agency schema, so a search_path alone cannot isolate tests.
const {Pool}=require('pg');
const {randomBytes}=require('node:crypto');
const created=[];
afterAll(async()=>{
  for(const {admin,name,pool} of created){
    if (!pool.ending) await pool.end();
    try { await admin.query('DROP DATABASE '+name); } finally { await admin.end(); }
  }
},30000);
module.exports=async function fresh(url){
  const name='desk_test_'+randomBytes(10).toString('hex');
  const target=new URL(url);
  target.pathname='/'+name;
  const admin=new Pool({connectionString:url,max:1});
  try { await admin.query('CREATE DATABASE '+name); }
  catch(err){await admin.end();throw err;}
  const pool=new Pool({connectionString:target.toString(),max:5});
  created.push({admin,name,pool});
  return pool;
};
