const fs=require('node:fs'),path=require('node:path');
const {context,handlers,root}=require('./platform');
const database=require('./src/database/db');
const service=n=>require('./electron/services/'+n);
function identity(db,p){
 const roleId=db.prepare(`INSERT INTO roles(name,server_role_id,is_owner) VALUES(?,?,?)
   ON CONFLICT(server_role_id) DO UPDATE SET name=excluded.name WHERE roles.name<>excluded.name RETURNING id`).get(p.roleName,p.roleId,+p.isOwner)?.id
   ??db.prepare('SELECT id FROM roles WHERE server_role_id=?').get(p.roleId).id;
 const id=db.prepare(`INSERT INTO users(staff_uuid,username,full_name,password_hash,role_id,server_status)
   VALUES(?,?,?,'!',?,'online') ON CONFLICT(staff_uuid) DO UPDATE SET username=excluded.username,full_name=excluded.full_name,role_id=excluded.role_id
   WHERE (users.username,users.full_name,users.role_id) IS DISTINCT FROM (excluded.username,excluded.full_name,excluded.role_id) RETURNING id`).get(p.userId,p.username,p.fullName,roleId)?.id
   ??db.prepare('SELECT id FROM users WHERE staff_uuid=?').get(p.userId).id;
 const role=p.isOwner?'Admin':p.roleName;
 const permissions=p.isOwner?require('../src/security/roles').ROLE_PRESETS.Owner.permissions:p.permissions;
 const caps=new Set(p.capabilities);
 if(p.isOwner)for(const c of ['approve_requests','view_profit','view_supplier_costs','export_reports','manage_attendance','manage_chat','view_staff_monitoring'])caps.add(c);
 return {id,roleId,role,roleName:role,isOwner:p.isOwner,staffUuid:p.userId,username:p.username,fullName:p.fullName,mode:'online',mustChangePassword:p.mustChangePassword,permissions,capabilities:Object.fromEntries([...caps].map(c=>[c,true]))};
}
function create(config){
 const db=database.connect({connectionString:config.databaseUrl,ssl:config.databaseSsl?{rejectUnauthorized:false}:undefined});
 service('documentService').initStorage(root);
 service('emailRepository').recoverInterruptedSends();service('emailTemplateService').ensureSystemTemplates();service('emailAutomationControlService').ensureRules();service('notificationService').generate();
 const templates=service('invoiceTemplateService');
 templates.ensureDefaultTemplate();templates.installRmtTemplate();templates.installLanguageTemplates();
 require('./electron/ipc/handlers').registerIpcHandlers();
 if(process.env.AGENCY_EMAIL_SCHEDULER==='true')service('emailScheduler').start();
 else if(process.env.AGENCY_INBOX_SYNC!=='false') {
   setInterval(()=>service('emailInboxService').sync().catch(()=>console.error('Inbox sync failed')),300000).unref();
 }
 const {validateRequest}=require('./requestValidation');
 return async (p,{channel,args=[],uploads=[]})=>{
  const invalid=validateRequest(channel,args,uploads);
  if(invalid)return {ok:false,error:invalid};
  if(!handlers.has(channel)&&!['desktop:session','desktop:activity','backup:create','backup:cloudStatus','backup:cloudRun'].includes(channel))
    return {ok:false,error:'Unknown operation.'};
  const user=identity(db,p);
  if(channel==='desktop:session')return {ok:true,data:user};
  if(channel==='desktop:activity'){
    if(!user.permissions.staff?.view)return {ok:false,error:'Staff permission required.'};
    return {ok:true,data:db.prepare('SELECT a.seq AS id,a.at,u.full_name AS actor,a.action,a.entity AS description FROM public.audit_log a LEFT JOIN public.users u ON u.id=a.actor_id ORDER BY a.seq DESC LIMIT 1000').all()};
  }
  if(channel==='backup:cloudStatus'||channel==='backup:cloudRun'){
    if(!p.isOwner)return {ok:false,error:'Only the owner can manage cloud backups.'};
    if(!config.cloud)return {ok:false,error:'Update the office server.'};
    if(channel==='backup:cloudRun')config.cloud.run(true).catch(()=>console.error('Cloud backup failed.'));
    return {ok:true,data:config.cloud.status()};
  }
  if(channel==='backup:create'){
    if(!p.isOwner)return {ok:false,error:'Only the owner can back up the server.'};
    try{
      const b=await require('../src/database/backup').backupDatabase({url:config.databaseUrl,dir:config.backupDir});
      return {ok:true,data:{name:path.basename(b.file),saved:true}};
    }catch{return {ok:false,error:'Server backup failed. Check pg_dump, pg_restore and the backup folder.'};}
  }
  const handler=handlers.get(channel);

  const c={user,uploads};
  try{
   const r=await context.run(c,()=>handler({},...args));
   if(r.ok&&channel.startsWith('dashboard:')&&r.data)r.data=require('./dashboard')(channel,user,r.data);
   if(r.ok&&c.download)r.file={name:path.basename(c.download),data:fs.readFileSync(c.download,'base64')};
   if(r.ok&&c.pdf)r.pdf=c.pdf;
   return r;
  }finally{if(c.tmp)fs.rmSync(c.tmp,{recursive:true,force:true});}
 };
}
module.exports={create};
