function claim(db,b,pkg){
 if(!pkg?.components.some(c=>c.shared)||!b.group_id)return
 const links=require('./groupBookingLink').GROUPS[b.group_type]
 if(!links)throw Error('Select a valid group.')
 db.prepare('SELECT id FROM '+links.parent+' WHERE id=? FOR UPDATE').get(b.group_id)
 for(const c of pkg.components.filter(c=>c.shared)){
  const row=db.prepare('SELECT * FROM shared_operations WHERE group_type=? AND group_id=? AND service_key=?').get(b.group_type,b.group_id,c.shared)
  if(!row)continue
  if(row.signature!==signature(c))throw Error('Shared cost or supplier changed. Review the group first.')
  c.sharedCost=c.cost;c.linked=true;c.cost=0
 }
 pkg.estimated_cost=require('./money').round2(pkg.components.reduce((a,c)=>a+c.cost,0))
}
const signature=c=>JSON.stringify([c.component_type,c.cost,c.supplier_id||null,c.service_date])
function register(db,b,pkg,id){
 if(!pkg||!b.group_id)return
 for(const c of pkg.components.filter(c=>c.shared&&!c.linked)){
  db.prepare('INSERT INTO shared_operations(group_type,group_id,service_key,booking_id,component_id,signature,operation_id) VALUES(?,?,?,?,?,?,?)').run(b.group_type,b.group_id,c.shared,id,c.id||0,signature(c),c.operation.id)
 }
}
// Read-only references. Never include these rows in another booking's billable costs.
function references(db,b,snapshot){
 if(!b.group_id||b.status==='Cancelled'||!snapshot?.components?.some(c=>c.shared))return []
 const out=[]
 for(const c of snapshot.components.filter(c=>c.shared)){
  const s=db.prepare('SELECT booking_id,operation_id,signature FROM shared_operations WHERE group_type=? AND group_id=? AND service_key=?').get(b.group_type,b.group_id,c.shared)
  if(s?.booking_id===b.id)continue
  const table=require('./packageService').COMPONENT_TYPE_GROUPS[c.component_type]?.table
  if(!table)continue
  const match=s&&JSON.parse(s.signature)[0]===c.component_type
  const line=match&&db.prepare('SELECT status FROM '+table+' WHERE booking_id=? AND id=?').get(s.booking_id,s.operation_id)
  out.push({table,service:c.component_type,key:c.shared,date:c.service_date,status:line?.status||'Review required'})
 }
 return out
}
// Assign an ungrouped booking to its first departure without moving any posted service.
function attach(db,b,snapshot){
 const parent=require('./groupBookingLink').GROUPS[b.group_type]?.parent
 if(!parent||!b.group_id||b.status==='Cancelled')throw Error('Check the departure before assigning shared services.')
 const group=db.prepare('SELECT * FROM '+parent+' WHERE id=? FOR UPDATE').get(b.group_id)
 if(!group||group.region&&snapshot.fares?.plan?.region&&group.region!==snapshot.fares.plan.region)throw Error('Select a matching departure.')
 for(const [position,c] of snapshot.components.entries()){
  if(!c.shared)continue
  const table=require('./packageService').COMPONENT_TYPE_GROUPS[c.component_type]?.table
  const ref=db.prepare('SELECT operation_id FROM travel_lines WHERE booking_id=? AND position=?').get(b.id,position)
  const operation=table&&ref&&db.prepare('SELECT id,status,cost FROM '+table+' WHERE booking_id=? AND id=? FOR UPDATE').get(b.id,ref.operation_id)
  if(!operation||c.linked||operation.status==='Cancelled'||Number(operation.cost)!==Number(c.cost))throw Error('Review the shared service before assignment.')
  if(db.prepare('SELECT 1 FROM shared_operations WHERE group_type=? AND group_id=? AND service_key=?').get(b.group_type,b.group_id,c.shared))throw Error('The departure already has this shared service. Reconcile both plans first.')
  register(db,b,{components:[{...c,id:c.component_id,operation}]},b.id)
 }
}
function restore(db,b,snapshot){
 if(!b.group_id)return
 const parent=require('./groupBookingLink').GROUPS[b.group_type]?.parent
 if(!parent)throw Error('Review the departure before restoring.')
 db.prepare('SELECT id FROM '+parent+' WHERE id=? FOR UPDATE').get(b.group_id)
 for(const [position,c] of snapshot.components.entries()){
  if(!c.shared)continue
  const table=require('./packageService').COMPONENT_TYPE_GROUPS[c.component_type]?.table
  const current=db.prepare('SELECT * FROM shared_operations WHERE group_type=? AND group_id=? AND service_key=? FOR UPDATE').get(b.group_type,b.group_id,c.shared)
  const error='Reconcile this shared operation before restoring the booking.'
  if(!table)throw Error(error)
  const ref=db.prepare('SELECT operation_id FROM travel_lines WHERE booking_id=? AND position=?').get(b.id,position)
  const own=ref&&db.prepare('SELECT status,cost FROM '+table+' WHERE id=? AND booking_id=? FOR UPDATE').get(ref.operation_id,b.id)
  const price=c.sharedCost??c.cost
  const expected=signature({...c,cost:price})
  if(current){
   // A transferred service stays with its active holder. Never reopen a second copy.
   if(own||current.signature!==expected||!db.prepare("SELECT id FROM "+table+" WHERE id=? AND booking_id=? AND status<>'Cancelled'").get(current.operation_id,current.booking_id))throw Error(error)
   continue
  }
  if(!own||c.linked||Number(own.cost)!==Number(price)||own.status!=='Cancelled'||
    !db.prepare('SELECT 1 FROM cancelled_service_lines WHERE booking_id=? AND line_table=? AND line_id=? AND restored_at IS NULL').get(b.id,table,ref.operation_id))throw Error(error)
  register(db,b,{components:[{...c,id:c.component_id,operation:{id:ref.operation_id}}]},b.id)
 }
}
function release(db,id){
 const shares=db.prepare('SELECT * FROM shared_operations WHERE booking_id=? FOR UPDATE').all(id)
 for(const s of shares){
  const target=db.prepare("SELECT id,customer_id,package_snapshot FROM bookings WHERE group_type=? AND group_id=? AND id<>? AND status<>'Cancelled' ORDER BY id FOR UPDATE").all(s.group_type,s.group_id,id).find(b=>b.package_snapshot&&JSON.parse(b.package_snapshot).components?.some(c=>c.shared===s.service_key))
  if(!target){
   db.prepare('DELETE FROM shared_operations WHERE booking_id=? AND service_key=?').run(id,s.service_key)
   continue
  }
  const table=require('./packageService').COMPONENT_TYPE_GROUPS[JSON.parse(s.signature)[0]].table
  if(!['transportation','other_services'].includes(table)||db.prepare('SELECT id FROM supplier_invoices WHERE booking_id IN (?,?)').get(id,target.id))throw Error('Review shared service and supplier bills before cancellation.')
  const ok=db.prepare("UPDATE "+table+" SET booking_id=? WHERE booking_id=? AND id=? AND status IN ('Scheduled','Pending')").run(target.id,id,s.operation_id)
  if(ok.changes!==1)throw Error('Shared service requires manual review.')
  if(table==='other_services')db.prepare("UPDATE other_services SET customer_id=? WHERE id=?").run(target.customer_id,s.operation_id)
  db.prepare('UPDATE shared_operations SET booking_id=? WHERE booking_id=? AND service_key=?').run(target.id,id,s.service_key)
  db.prepare("INSERT INTO audit_logs(action,record_type,record_id,description) VALUES ('Shared service transferred','booking',?,?)").run(target.id,'From booking '+id+' • '+s.service_key)
 }
 db.prepare('DELETE FROM travel_allocations WHERE booking_id=?').run(id)
}
function allocate(db,id,p){
 const b=db.prepare("SELECT * FROM bookings WHERE id=? AND group_type='Tour' AND group_id=? AND status<>'Cancelled' FOR UPDATE").get(p.booking_id,id)
 const n=Number(p.passenger),clean=x=>String(x||'').trim().toUpperCase().slice(0,120)||null
 if(!b||!Number.isInteger(n)||n<1||n>b.number_of_passengers)throw Error('Check booking and passenger number.')
 const room=clean(p.room),capacity=Number(p.capacity||1),vehicle=clean(p.vehicle),seat=clean(p.seat)
 if(!!vehicle!==!!seat)throw Error('Supply both vehicle and seat.')
 db.prepare('DELETE FROM travel_allocations WHERE booking_id=? AND passenger=?').run(b.id,n)
 if(p.release)return
 if(room){
 const others=db.prepare('SELECT capacity FROM travel_allocations WHERE tour_id=? AND room=?').all(id,room)
 if(others.length>=capacity||others.some(x=>x.capacity!==capacity))throw Error('Room is full or capacity differs.')
 }
 if(seat&&db.prepare('SELECT 1 FROM travel_allocations WHERE tour_id=? AND vehicle=? AND seat=?').get(id,vehicle,seat))throw Error('Seat already allocated.')
 db.prepare('INSERT INTO travel_allocations(tour_id,booking_id,passenger,vehicle,seat,room,capacity,flight,guide) VALUES(?,?,?,?,?,?,?,?,?)').run(id,b.id,n,vehicle,seat,room,capacity,clean(p.flight),clean(p.guide))
}
function resize(db,b,sold,n){
 if(!sold.quoted_count||b.party_ref||db.prepare('SELECT id FROM supplier_invoices WHERE booking_id=?').get(b.id))throw Error('Review supplier or passenger allocations before resizing.')
 for(const [index,c] of sold.components.entries()){
  if(['Adult','Child','Infant'].includes(c.basis))throw Error('Review the passenger age mix first.')
  if(c.basis!=='Passenger')continue
  const table=require('./packageService').COMPONENT_TYPE_GROUPS[c.component_type].table
  const ref=db.prepare('SELECT operation_id FROM travel_lines WHERE booking_id=? AND position=?').get(b.id,index)
  const line=db.prepare('SELECT * FROM '+table+' WHERE booking_id=? AND id=? FOR UPDATE').get(b.id,ref?.operation_id||0)
  if(!line)throw Error('Review detached operation before resizing.')
  if(line.status==='Cancelled')continue
  if(!['Pending','Scheduled','Documents Pending'].includes(line.status)||line.confirmation_number||line.pnr||line.ticket_number||line.application_number)throw Error('Review confirmed services before resizing.')
  const scale=x=>require('./money').round2(x*n/sold.quoted_count)
  if(Math.abs(line.cost-require('./money').round2(c.cost*b.number_of_passengers/sold.quoted_count))>0.005)throw Error('Review amended service costs before resizing.')
  db.prepare('UPDATE '+table+' SET cost=?,selling_price=? WHERE id=?').run(scale(c.cost),scale(c.selling_price),line.id)
 }
 db.prepare('UPDATE bookings SET ready_at=NULL,ready_override_reason=NULL WHERE id=?').run(b.id)
 db.prepare("INSERT INTO audit_logs(action,record_type,record_id,description) VALUES('Headcount changed','booking',?,?)").run(b.id,b.number_of_passengers+' to '+n)
}
module.exports={attach,restore,references,claim,register,release,allocate,resize}
