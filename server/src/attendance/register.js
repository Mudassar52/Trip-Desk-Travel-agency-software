const {AttendanceError}=require('./attendanceService');
const {hm,localDate,lateness}=require('./attendanceCore');
const minute=60000, DAY=86400000;
const validUser=id=>typeof id==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
const check=(valid,msg,status=400)=>{if(!valid)throw new AttendanceError(status===403?'FORBIDDEN':'VALIDATION',msg,status)};
function validDay(d){
 check(typeof d==='string' && /^20\d\d-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) &&
   new Date(d).toISOString().slice(0,10)===d,'Choose a valid date.');
 return d;
}
function span(from,to){
 validDay(from);validDay(to);
 check(from<=to && Date.parse(to)-Date.parse(from)<62*DAY,'Choose 1 to 62 days.');
}
function classify({date,today,shift,mark,correction,leave,holiday,legacy,now}){
 if(correction?.cancelled){
   return {...classify({date,today,shift,leave,holiday,now}),corrected:true,cancelled:true};
 }
 const weekend=shift.off.includes(new Date(date).getUTCDay());
 const row={date,workStart:shift.workStart,workEnd:shift.workEnd,off:weekend||!!holiday,holiday,leave,
   lateMinutes:0,earlyMinutes:0,otMinutes:0,sessionMs:0};
 const start=Date.parse(date)-shift.utcOffsetMinutes*minute;
 const stamp=t=>start+hm(t)*minute;
 const input=correction?stamp(correction.time_in):mark?+new Date(mark.time_in):legacy?.firstLogin?Date.parse(legacy.firstLogin):null;
 const output=correction?stamp(correction.time_out):mark?.time_out?+new Date(mark.time_out):legacy?.lastLogout?Date.parse(legacy.lastLogout):null;
 if(input==null){
  row.code=holiday?'H':weekend?'W':leave==='Paid'?'PL':leave==='Unpaid'?'UL':date<today&&!legacy?'A':legacy?'—':'·';
  return row;
 }
 const open=output==null||!!legacy?.endedWithoutLogout&&!correction;
 const duration=open?(date===today?Math.max(0,now-input):0):Math.max(0,output-input);
 const scheduled=hm(shift.workEnd)-hm(shift.workStart);
 const timing=lateness({firstLogin:input,lastLogout:output,dayStart:start,settings:shift,unclosed:open});
 const code=open?(date===today?'IN':'?'):!row.off&&duration<scheduled*minute/2?'HD':timing.lateMinutes&&!row.off?'L':'P';
 const clock=t=>new Date(t+shift.utcOffsetMinutes*minute).toISOString().slice(11,16);
 return {...row,...(!row.off?timing:{}),code,clockIn:clock(input),clockOut:open?null:clock(output),
  corrected:!!correction,originalIn:mark?clock(+new Date(mark.time_in)):legacy?.firstLogin?clock(Date.parse(legacy.firstLogin)):null,
  originalOut:mark?.time_out?clock(+new Date(mark.time_out)):legacy?.lastLogout?clock(Date.parse(legacy.lastLogout)):null,
  sessionMs:legacy&&!correction?legacy.sessionMs:duration,
  otMinutes:open||legacy||leave?0:Math.max(0,Math.floor(duration/minute)-(row.off?0:scheduled))};
}
function createRegister({pool,attendance,auth,now=Date.now}){
 return async function register(p,b){
  const st=await attendance.getSettings(p), uid=p.userId;
  const today=localDate(now(),st.utcOffsetMinutes);
  const manager=auth.hasCapability(p,'manage_attendance'), monitor=auth.hasCapability(p,'view_staff_monitoring');
  const base={workStart:st.workStart,workEnd:st.workEnd,graceMinutes:st.graceMinutes,off:[0],utcOffsetMinutes:st.utcOffsetMinutes};
  const action=b.action||'today';
  const ownShift=async db=>{
   const saved=(await db.query('SELECT shift FROM staff_shifts WHERE user_id=$1 AND effective<=$2 ORDER BY effective DESC LIMIT 1',[uid,today])).rows[0];
   return {...base,...saved?.shift};
  };
  const latest=async db=>(await db.query("SELECT * FROM attendance_corrections WHERE user_id=$1 AND day=$2 AND status='approved' AND NOT superseded ORDER BY created_at DESC LIMIT 1",[uid,today])).rows[0];
  if(action==='pendingCount'){
   check(p.isOwner,'Owner only.',403);
   return {count:(await pool.query("SELECT count(*)::int AS n FROM attendance_corrections WHERE status='pending'")).rows[0].n};
  }
  if(action==='salaryNotice'){
   check(p.isOwner,'Owner only.',403);
   validDay(b.day);check(validUser(b.employee),'Select employee.');
   return {approved:!!(await pool.query("SELECT 1 FROM agency.pay_runs WHERE staff=$1 AND period=$2 AND state='Approved'",[b.employee,b.day.slice(0,7)])).rowCount};
  }
  if(action==='today'){
   const mark=(await pool.query('SELECT * FROM staff_marks WHERE user_id=$1 AND day=$2',[uid,today])).rows[0];
   const shift=mark?.shift||await ownShift(pool);
   const edit=await latest(pool);
   if(edit){
    const stamp=t=>t?new Date(Date.parse(today)+(hm(t)-shift.utcOffsetMinutes)*minute).toISOString():null;
    return {today,shift,timeIn:stamp(edit.time_in),timeOut:stamp(edit.time_out),now:now(),manager,monitor,cancelled:edit.cancelled,corrected:true};
   }
   return {today,shift,timeIn:mark?.time_in||null,timeOut:mark?.time_out||null,now:now(),manager,monitor};
  }
  if(action==='report'){
   const {from,to}=b;span(from,to);
   const selected=b.userId||(monitor?null:uid);
   check(monitor||selected===uid,'Only your own register is available.',403);
   check(!selected||validUser(selected),'Choose an employee.');
   const q=async(sql,params=[])=> (await pool.query(sql,params)).rows;
   const args=[selected,from,to];
   const [people,marks,shifts,holidays,leaves,corrections,cut,activity]=await Promise.all([
    q(`SELECT id AS "userId",full_name AS name,created_at AS joined,is_active AS active FROM users
       WHERE ($1::uuid IS NULL OR id=$1) AND removed_at IS NULL ORDER BY full_name`,[monitor?null:uid]),
    q('SELECT *,day::text AS date FROM staff_marks WHERE ($1::uuid IS NULL OR user_id=$1) AND day BETWEEN $2 AND $3',args),
    q('SELECT user_id,effective::text,shift FROM staff_shifts WHERE ($1::uuid IS NULL OR user_id=$1) AND effective<=$2 ORDER BY effective DESC',[selected,to]),
    q('SELECT day::text,title FROM office_holidays WHERE day BETWEEN $1 AND $2 ORDER BY day',[from,to]),
    q("SELECT user_id,first_day::text,last_day::text,kind FROM staff_leave WHERE ($1::uuid IS NULL OR user_id=$1) AND last_day>=$2 AND first_day<=$3 AND status='Approved'",args),
    q("SELECT DISTINCT ON(user_id,day) user_id,day::text AS date,time_in,time_out,cancelled FROM attendance_corrections WHERE ($1::uuid IS NULL OR user_id=$1) AND day BETWEEN $2 AND $3 AND status='approved' AND NOT superseded ORDER BY user_id,day,created_at DESC",args),
    q('SELECT day::text FROM register_start'),
    attendance.report(p,{from,to,userId:selected})
   ]);
   const start=cut[0].day;
   const index=(items,key)=>new Map(items.map(x=>[key(x),x]));
   const punches=index(marks,x=>x.user_id+x.date),edits=index(corrections,x=>x.user_id+x.date);
   const sessions=index(activity.rows,x=>x.userId+x.date), closed=index(holidays,x=>x.day);
   const rows=[];
   for(const person of people){
    const {userId,name}=person;
    if(selected&&userId!==selected)continue;
    const assigned=shifts.filter(x=>x.user_id===userId),timeOff=leaves.filter(x=>x.user_id===userId);
    const joined=localDate(+new Date(person.joined),st.utcOffsetMinutes);
    for(let t=Date.parse(from);t<=Date.parse(to);t+=DAY){
     const date=new Date(t).toISOString().slice(0,10),k=userId+date;
     const mark=punches.get(k),correction=edits.get(k),seen=sessions.get(k);
     const shift=mark?.shift||{...base,...assigned.find(x=>x.effective<=date)?.shift};
     const leave=timeOff.find(x=>x.first_day<=date&&x.last_day>=date)?.kind;
     if(!mark&&!correction&&((!person.active||date<joined||date<start)&&!(date<start&&seen)))continue;
     const row=classify({date,today,shift,mark,correction,leave,holiday:closed.get(date)?.title,legacy:date<start?seen:null,now:now()});
     rows.push({...row,userId,name,legacy:date<start,activeMs:seen?.activeMs||0,idleMs:seen?.idleMs||0,breakMs:seen?.breakMs||0,
       lockedMs:seen?.lockedMs||0,disconnectedMs:seen?.disconnectedMs||0,completedActivities:seen?.completedActivities||0,
       breakOverMinutes:seen?.breakOverMinutes||0,moduleMs:seen?.moduleMs||{}});
    }
   }
   return {rows,people,holidays,shifts,start,today,settings:st};
  }
  if(action==='requests'){
   const result=await pool.query(`SELECT l.id,l.user_id,u.full_name AS name,l.first_day::text,l.last_day::text,l.kind,l.reason,l.status
    FROM staff_leave l JOIN users u ON u.id=l.user_id WHERE ($1::boolean OR l.user_id=$2)
    ORDER BY (l.status='Pending') DESC,l.created_at DESC LIMIT 250`,[manager,uid]);
   return {requests:result.rows};
  }
  const db=await pool.connect();
  try{
   await db.query('BEGIN');
   const staff=action==='shift'?b.employee:uid;
   const log={};
   if(action==='in'||action==='out'){
    check(b.day===today,'The office day changed. Refresh attendance.');
    check(!b.userId||b.userId===uid,'Only mark your own attendance.',403);
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[uid+'|'+today]);
    const edit=await latest(db);
    if(edit){
     check(edit.cancelled&&action==='in','Attendance already corrected. Refresh attendance.');
     await db.query("UPDATE attendance_corrections SET superseded=true WHERE user_id=$1 AND day=$2 AND status='approved'",[uid,today]);
     // The cancelled punch, including both timestamps and shift, is archived in prior.raw.
     await db.query('DELETE FROM staff_marks WHERE user_id=$1 AND day=$2',[uid,today]);
    }
    const shift=await ownShift(db);
    const result=action==='in'?
     await db.query('INSERT INTO staff_marks(user_id,day,time_in,shift) VALUES ($1,$2,clock_timestamp(),$3) ON CONFLICT DO NOTHING',[uid,today,shift]):
     await db.query('UPDATE staff_marks SET time_out=clock_timestamp() WHERE user_id=$1 AND day=$2 AND time_out IS NULL',[uid,today]);
    check(result.rowCount===1,action==='in'?'Already checked in today.':'No open check-in for today.');
    log.day=today;
   }else if(action==='leave'){
    span(b.from,b.to);
    const reason=String(b.reason||'').trim();
    check(['Paid','Unpaid'].includes(b.kind)&&reason.length>=3&&reason.length<=500,'Choose a leave type and write a reason (3–500 characters).');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[uid]);
    const overlap=await db.query("SELECT 1 FROM staff_leave WHERE user_id=$1 AND status IN ('Pending','Approved') AND first_day<=$2 AND last_day>=$3",[uid,b.to,b.from]);
    check(!overlap.rowCount,'A leave request already covers these dates.');
    log.request=(await db.query('INSERT INTO staff_leave(user_id,first_day,last_day,kind,reason) VALUES($1,$2,$3,$4,$5) RETURNING id',[uid,b.from,b.to,b.kind,reason])).rows[0].id;
   }else if(action==='decision'){
    check(['Approved','Rejected','Withdrawn'].includes(b.status)&&/^\d+$/.test(String(b.id)),'Invalid decision.');
    const withdraw=b.status==='Withdrawn';
    check(withdraw||manager,'Manager permission required.',403);
    const result=await db.query(`UPDATE staff_leave SET status=$1,decided_by=$2,decided_at=now()
     WHERE id=$3 AND status='Pending' AND ${withdraw?'user_id=$2':p.isOwner?'TRUE':'user_id<>$2'}`,[b.status,uid,b.id]);
    check(result.rowCount===1,'Request unavailable, already decided or your own request.');
    log.request=b.id;log.status=b.status;
   }else if(action==='shift'){
    check(manager,'Manager permission required.',403);
    validDay(b.day);
    check(b.day>=today && hm(b.workStart)!=null&&hm(b.workEnd)>hm(b.workStart)&&hm(b.workEnd)!=null,'Choose today or later and a valid same-day shift.');
    check(Array.isArray(b.off)&&b.off.length<7&&b.off.every(x=>Number.isInteger(x)&&x>=0&&x<=6),'Choose valid days off.');
    check(validUser(staff),'Choose an employee.');
    check((await db.query('SELECT 1 FROM users WHERE id=$1 AND is_active AND removed_at IS NULL',[staff])).rowCount,'Select an employee.');
    const shift={workStart:b.workStart,workEnd:b.workEnd,off:b.off};
    await db.query('INSERT INTO staff_shifts VALUES($1,$2,$3,$4) ON CONFLICT(user_id,effective) DO UPDATE SET shift=excluded.shift,changed_by=excluded.changed_by',[staff,b.day,shift,uid]);
    Object.assign(log,{staff,shift,effective:b.day});
   }else if(action==='holiday'){
    check(manager,'Manager permission required.',403);validDay(b.day);
    const title=String(b.title||'').trim();
    if(b.remove===true)await db.query('DELETE FROM office_holidays WHERE day=$1',[b.day]);
    else{
     check(title.length>0&&title.length<=100,'Enter the holiday name.');
     await db.query('INSERT INTO office_holidays VALUES($1,$2,$3) ON CONFLICT(day) DO UPDATE SET title=excluded.title,changed_by=excluded.changed_by',[b.day,title,uid]);
    }
    Object.assign(log,{day:b.day,title,removed:b.remove===true});
   }else throw new AttendanceError('VALIDATION','Unknown action.');
   await db.query('INSERT INTO register_log(actor,action,details) VALUES($1,$2,$3)',[uid,action,log]);
   await db.query('COMMIT');
   return {saved:true};
  }catch(e){await db.query('ROLLBACK');throw e}finally{db.release()}
 };
}
module.exports={createRegister,classify};
