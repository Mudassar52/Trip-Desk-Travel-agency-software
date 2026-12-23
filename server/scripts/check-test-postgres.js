const {execFileSync}=require('node:child_process');
if(!process.env.PG_TEST_URL)throw Error('Set PG_TEST_URL to an isolated PostgreSQL test server with permission to create test databases.');
for(const tool of ['pg_dump','pg_restore']){
  try{execFileSync(tool,['--version'],{stdio:'inherit'});}
  catch{throw Error('Install the matching PostgreSQL client tools and put '+tool+' on PATH before running the full database suite.');}
}
