const {getDb}=require('../../src/database/db');
const {round2:r}=require('./money');
const {assertDateRange}=require('./validation');
const gl=require('./financialStatementsService');
const actor=()=>require('./sessionService').current().id;
const audit=(db,action,kind,id,description)=>db.prepare('INSERT INTO audit_logs(user_id,action,record_type,record_id,description) VALUES(?,?,?,?,?)').run(actor(),action,kind,id,description);
function range({from,to}){
  if(![from,to].every(d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)))throw Error('Choose both dates.');
  assertDateRange(from,to);
  return gl.buildJournal({dateTo:to}).lines.filter(l=>l.source!=='Year-End Close');
}
function periodReport({from,to}){
  const groups=new Map(), wages=new Map();
  for(const l of range({from,to})){
    if(l.date<from || !['Revenue','Expense'].includes(l.type)&&!['1500','2100'].includes(l.code))continue;
    if(l.code==='6200' && l.type==='Expense'){
      const month=l.date.slice(0,7);
      const w=wages.get(month)||{month,debits:0,credits:0,entries:0};
      w.debits=r(w.debits+l.debit);
      w.credits=r(w.credits+l.credit);
      w.net=r(w.debits-w.credits);
      w.entries++;
      wages.set(month,w);
    }
    const row=groups.get(l.code)||{code:l.code,label:l.name,type:l.type,value:0};
    row.value=r(row.value+(l.type==='Revenue'||l.code==='2100'?l.credit-l.debit:l.debit-l.credit));
    groups.set(l.code,row);
  }
  const rows=[...groups.values()].sort((a,b)=>a.code.localeCompare(b.code));
  const sum=type=>r(rows.filter(x=>x.type===type).reduce((a,x)=>a+x.value,0));
  const value=code=>groups.get(code)?.value||0;
  const revenue=sum('Revenue'),cost=value('5000'),expenses=r(sum('Expense')-cost);
  const posted=r(revenue-cost-expenses),summary=require('./profitService').getSummary({from,to});
  return {salaryMonths:[...wages.values()].sort((a,b)=>a.month.localeCompare(b.month)),rows,revenue,cost,expenses,posted,gross:r(revenue-cost),output:value('2100'),input:value('1500'),
    management:summary.profit,estimates:summary.provisionalCost,other:r(summary.postedProfit-posted)};
}
function chart(){
  const db=getDb();
  const editable=db.prepare('SELECT * FROM gl_accounts ORDER BY code').all();
  const known=new Map([...Object.values(gl.ACC),...gl.listAccounts()].filter(a=>a.type!=='Manual').map(a=>[a.code,a]));
  for(const a of editable)known.delete(a.code);
  return {editable,system:[...known.values()].sort((a,b)=>a.code.localeCompare(b.code))};
}
function saveChart({code,name,account_type,active}){
 const db=getDb();
 return db.transaction(()=>{
  if(typeof code!=='string'||!/^\d{4,8}$/.test(code))throw Error('Enter a 4–8 digit code.');
  const prev=db.prepare('SELECT * FROM gl_accounts WHERE code=? FOR UPDATE').get(code);
  if(prev){
    if(typeof active!=='boolean')throw Error('Account code already exists.');
    db.prepare('UPDATE gl_accounts SET is_active=? WHERE code=?').run(+active,code);
    audit(db,'Account status','gl_account',prev.id,code+(active?' enabled':' disabled'));
  }else{
    if(typeof active!=='undefined'||Object.values(gl.ACC).some(a=>a.code===code))throw Error('Use a new code outside system accounts.');
    if(typeof name!=='string'||!name.trim()||name.length>80||!['Expense','Revenue','Asset','Liability','Equity'].includes(account_type))throw Error('Choose an account name and type.');
    const id=db.prepare('INSERT INTO gl_accounts(code,name,account_type) VALUES(?,?,?)').run(code,name.trim(),account_type).lastInsertRowid;
    audit(db,'Account created','gl_account',id,code+' '+name.trim());
  }
  return {code};
 })();
}
function bankCheck({bank,from,to}){
 const db=getDb(),banks=db.prepare('SELECT id,account_name FROM bank_accounts ORDER BY account_name').all();
 if(!bank)return {banks};
 if(!banks.some(b=>b.id===Number(bank)))throw Error('Select a bank.');
 const lines=range({from,to}).filter(l=>l.code==='1200-'+Number(bank));
 const ledger=r(lines.reduce((a,l)=>a+l.debit-l.credit,0));
 const rows=lines.filter(l=>l.date>=from&&l.source!=='Opening Balance').map(l=>({date:l.date,ref:l.ref,description:l.description,amount:r(l.debit-l.credit)}));
 const history=db.prepare('SELECT id,start_day::text AS first_day,end_day::text AS last_day,closing,ledger, jsonb_array_length(matches) AS items FROM bank_checks WHERE bank_id=? ORDER BY id DESC LIMIT 12').all(bank);
 return {banks,rows,ledger,history};
}
function recordCheck({bank,from,to,closing,statement}){
 const db=getDb();
 return db.transaction(()=>{
  if(!bank||!Array.isArray(statement)||!statement.length||statement.length>5000||!Number.isFinite(closing))throw Error('Provide a statement and closing balance.');
  const {rows,ledger}=bankCheck({bank,from,to});
  if(ledger!==closing||statement.length!==rows.length)throw Error('Resolve all differences first.');
  const left=rows.slice();
  const matched=statement.map(({date,amount,ref})=>{
    const i=left.findIndex(l=>l.date===date&&l.amount===amount);
    if(i<0)throw Error('Movement changed. Refresh and compare again.');
    return {...left.splice(i,1)[0],statementRef:String(ref||'').slice(0,100)};
  });
  const id=db.prepare('INSERT INTO bank_checks(bank_id,start_day,end_day,closing,ledger,matches,actor) VALUES(?,?,?,?,?,?,?)').run(bank,from,to,closing,ledger,JSON.stringify(matched),actor()).lastInsertRowid;
  audit(db,'Statement checked','bank_check',id,'Bank '+bank+' through '+to);
  return {id};
 })();
}
module.exports={periodReport,chart,saveChart,bankCheck,recordCheck};
