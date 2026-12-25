const {getDb}=require('../../src/database/db')
const packages=require('./packageService')
const {round2}=require('./money')
const tables={flights:'Pending',hotels:'Pending',transportation:'Scheduled',other_services:'Pending'}
function amend(id,p,generate){
 const user=require('./sessionService').current()
 if(!user?.isOwner)throw Error('Only the owner may amend services.')
 const db=getDb()
 return db.transaction(()=>{
 const b=db.prepare('SELECT * FROM bookings WHERE id=? FOR UPDATE').get(id)
 if(!b||['Cancelled','Completed'].includes(b.status))throw Error('Choose an open booking.')
 const request=JSON.stringify([p.withdraw||null,p.withdraw?null:p.type,String(p.reason||'').trim(),Number(p.adjustment||0),Number(p.adjustInvoice||0),p.withdraw?null:[p.description,Number(p.cost||0),Number(p.supplier_id||0),p.date||null]])
 const old=db.prepare('SELECT booking_id,details FROM travel_amendments WHERE request_key=?').get(p.key)
 if(old){if(old.booking_id!==Number(id)||(old.details?.request&&old.details.request!==request))throw Error('Request already used.');return {id}}
 if(!String(p.reason||'').trim())throw Error('Enter an amendment reason.')
 if(p.withdraw&&db.prepare('SELECT id FROM supplier_invoices WHERE booking_id=?').get(id))throw Error('Review linked supplier bills before changing services.')
 const amount=Number(p.adjustment||0),cost=Number(p.cost||0)
 if(!Number.isFinite(amount)||!Number.isFinite(cost)||cost<0||round2(amount)!==amount||round2(cost)!==cost||b.total_price+amount<b.paid_amount)throw Error('Check amendment, cost and payments.')
 const posted=amount&&db.prepare("SELECT * FROM invoices WHERE booking_id=? AND status<>'Cancelled' FOR UPDATE").all(id)
 if(amount&&(b.party_ref||b.agent_id))throw Error('Review the passenger or agent agreement before adjusting this booking.')
 let invoice=null
 if(amount&&posted.length){
  invoice=posted.find(i=>i.id===Number(p.adjustInvoice)&&i.customer_id===b.customer_id)
  if(!invoice)throw Error('Choose a linked invoice for the debit or credit note.')
  if(posted.some(i=>Number(i.tax)||i.customer_id!==b.customer_id)||round2(posted.reduce((a,i)=>a+Number(i.total),0))!==round2(b.total_price))throw Error('Reconcile taxes and charges in Invoices first.')
  if(db.prepare('SELECT id FROM payments WHERE booking_id=? AND invoice_id IS NULL').get(id))throw Error('Allocate all booking receipts first.')
 }else if(p.adjustInvoice)throw Error('Refresh the linked invoice and enter the adjustment again.')
 let service=p.type
 if(p.withdraw){
 const [table,rowId]=p.withdraw.split(':')
 if(!Object.hasOwn(tables,table))throw Error('Use the dedicated cancellation workflow.')
 const row=db.prepare('SELECT * FROM '+table+' WHERE booking_id=? AND id=? FOR UPDATE').get(id,rowId)
 service=row?.service_type||({flights:'Flight',transportation:'Transport',hotels:'Hotel',other_services:'Other Services'})[table]
 if(!row||row.status!==tables[table]||row.ticket_number||row.pnr||row.confirmation_number||row.booking_reference)throw Error('Only unconfirmed plans can be withdrawn.')
 if(db.prepare('SELECT signature FROM shared_operations WHERE booking_id=? AND operation_id=?').all(id,rowId).some(s=>packages.COMPONENT_TYPE_GROUPS[JSON.parse(s.signature)[0]]?.table===table))throw Error('Review shared group operations first.')
 db.prepare("UPDATE "+table+" SET status='Cancelled' WHERE booking_id=? AND id=?").run(id,rowId)
 }else{
 if(!Object.hasOwn(packages.COMPONENT_TYPE_GROUPS,p.type)||!p.description?.trim())throw Error('Choose a service and enter details.')
 if(!require('./travelRules')(b).passport&&['Visa','International Flight'].includes(p.type))throw Error('Review the travel region before adding an international service.')
 const result=generate(id,b.customer_id,{components:[{component_type:p.type,description:p.description,cost,selling_price:Math.max(amount,0),supplier_id:p.supplier_id||null,service_date:p.date||null}]})
 if(result.skipped.length)throw Error(result.skipped.join(', '))
 }
 // Credit notes already settle the gross booking through bookingPaidSync.
 // Increase the gross agreement only for a new debit or an unbilled amendment.
 const delta=invoice&&amount<0?0:amount
 db.prepare('UPDATE bookings SET total_price=total_price+?,remaining_amount=remaining_amount+?,ready_at=NULL,ready_override_reason=NULL WHERE id=?').run(delta,delta,id)
 let note=null
 if(invoice){
   const notes=require('./creditNoteService')
   const post=amount>0?notes.createCustomerDebit:notes.createCustomerCredit
   note=post({invoice_id:invoice.id,amount:Math.abs(amount),reason:'Service amendment • '+String(p.reason).trim()},user.id)
 }
 db.prepare('INSERT INTO travel_amendments(request_key,booking_id,actor,reason,details) VALUES(?,?,?,?,?)').run(p.key,id,user.username,p.reason,JSON.stringify({request,type:service,withdraw:p.withdraw,amount,cost:p.withdraw?0:cost,note:note?.note_number,invoice:invoice?.invoice_number,previous:b.total_price}))
 db.prepare("INSERT INTO audit_logs(action,record_type,record_id,description) VALUES('Travel amendment','booking',?,?)").run(id,(p.withdraw||p.type)+' • '+p.reason+' • '+amount)
 return {id}
 })()
}
module.exports={amend}
