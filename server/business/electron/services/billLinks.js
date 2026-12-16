const {getDb}=require('../../src/database/db');
const {serviceRows}=require('./serviceCosts');
const lock=require('./periodLockService');
function options(bookingId,supplierId){
  const db=getDb();
  const booking=db.prepare('SELECT status FROM bookings WHERE id=?').get(bookingId);
  if(!booking || booking.status==='Cancelled')throw Error('Select a booking that has not been cancelled.');
  const rows=db.prepare(`SELECT s.service_key,s.label,s.kind,s.cost,s.supplier_id,l.bill_id
    FROM (${serviceRows}) s LEFT JOIN bill_services l ON l.service_key=s.service_key
    WHERE s.booking_id=? ORDER BY s.kind,s.service_key`).all(bookingId);
  const eligible=rows.filter(r=>!r.supplier_id||r.supplier_id===Number(supplierId));
  const legacy=db.prepare(`SELECT si.id,si.invoice_number FROM supplier_invoices si WHERE si.booking_id=? AND si.supplier_id=?
    AND NOT EXISTS(SELECT 1 FROM bill_services l WHERE l.bill_id=si.id) ORDER BY si.id`).all(bookingId,supplierId);
  return {rows:eligible,other:rows.length-eligible.length,legacy};
}
function prepare(db,p,existing){
  if(!p.booking_id){
    if(p.service_keys?.length||!p.general_purchase)throw Error('Choose a booking or explicitly confirm a general purchase.');
    return [];
  }
  if(!db.prepare('SELECT id FROM bookings WHERE id=? FOR UPDATE').get(p.booking_id))throw Error('Booking not found.');
  const {rows,other,legacy}=options(p.booking_id,p.supplier_id);
  const free=rows.filter(r=>!r.bill_id);
  let keys=p.service_keys;
  if(keys==null && free.length===1)keys=[free[0].service_key];
  if(!Array.isArray(keys??[])||new Set(keys).size!==(keys||[]).length)throw Error('Invalid service selection.');
  if(!rows.length && other)throw Error('Choose the supplier recorded on this booking.');
  if(!rows.length && !keys?.length)return [];
  if(!keys?.length)throw Error(free.length?'Choose the services covered by this bill.':'All services have already been billed.');
  if(legacy.some(r=>r.id!==existing)&&!existing)throw Error('Match the earlier bill to its services first.');
  if(keys.some(k=>!free.some(r=>r.service_key===k)))throw Error('Service has already been billed or belongs to another booking or supplier.');
  if(!(Number(p.amount)>0))throw Error('Enter a positive service cost.');
  return keys;
}
function save(db,id,booking,keys){
  for(const key of keys)db.prepare('INSERT INTO bill_services(bill_id,booking_id,service_key) VALUES(?,?,?)').run(id,booking,key);
}
function link(id,p){
  const db=getDb();
  return db.transaction(()=>{
    const bill=db.prepare('SELECT * FROM supplier_invoices WHERE id=? FOR UPDATE').get(id);
    if(!bill||!p.booking_id||bill.booking_id&&bill.booking_id!==Number(p.booking_id))throw Error('Check the booking and invoice.');
    lock.assertOpen(bill.invoice_date,'This supplier invoice');
    if(db.prepare('SELECT 1 FROM bill_services WHERE bill_id=?').get(id))throw Error('This bill is already matched.');
    if(db.prepare('SELECT 1 FROM supplier_payments WHERE supplier_invoice_id=? AND booking_id IS NOT NULL AND booking_id<>?').get(id,p.booking_id))throw Error('A payment is tied to another booking.');
    const keys=prepare(db,{...bill,booking_id:p.booking_id,service_keys:p.service_keys},bill.id);
    db.prepare('UPDATE supplier_invoices SET booking_id=? WHERE id=?').run(p.booking_id,id);
    save(db,id,p.booking_id,keys);
    db.prepare("INSERT INTO audit_logs(user_id,action,record_type,record_id,description) VALUES(?,'Bill matched','supplier_invoice',?,?)").run(require('./sessionService').current().id,id,'Booking '+p.booking_id+' '+keys.join(', '));
    return {id};
  })();
}
module.exports={options,prepare,save,link};
