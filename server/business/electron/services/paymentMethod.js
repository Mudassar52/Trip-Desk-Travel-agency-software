function standard(type){
  return type==='Cash'?'Cash':type==='Bank'?'Bank Transfer':undefined;
}
function conflicts(type,method){
  const name=String(method||'').trim().replace(/\s+/g,' ').toLowerCase();
  return (type==='Cash' && name==='bank transfer') || (type==='Bank' && name==='cash');
}
function assertCompatible(type,method){
  if(conflicts(type,method))throw Error('Payment method does not match the '+type+' account. Choose '+standard(type)+' or another compatible method.');
}
// Supplier advance returns derive their method from the account on every read.
function methods(row,toType,previousType=row.account_type){

  const fromMethod=row.payment_method||standard(previousType||toType);
  const change=conflicts(toType,fromMethod) || (previousType && previousType!==toType);
  return {fromMethod,toMethod:change?standard(toType):fromMethod};
}

// Callers validate the source against their own allowlist and lock the payment.
function assign(db,source,id,type,account,method){
  if(source==='supplier_advance_returns'){
    db.prepare(`UPDATE ${source} SET account_type=?,account_id=? WHERE id=?`).run(type,account,id);
    return;
  }
  // Keep the generated invoice receipt label current without rewriting custom notes.
  const notes=source==='payments'?", notes=CASE WHEN notes='Invoice receipt - ' || payment_method THEN 'Invoice receipt - ' || ? ELSE notes END":'';
  db.prepare(`UPDATE ${source} SET account_type=?,account_id=?,payment_method=?${notes} WHERE id=?`)
    .run(type,account,method,...(notes?[method]:[]),id);
}
module.exports={methods,assign,standard,assertCompatible,conflicts};

// The alias is supplied by the register, never by the request.
function conflictFilter(alias){
  const normalized=`trim(regexp_replace(lower(${alias}.payment_method),'[[:space:]]+',' ','g'))`;
  return `(${alias}.account_id IS NOT NULL AND
    ((${alias}.account_type='Cash' AND ${normalized}='bank transfer') OR
     (${alias}.account_type='Bank' AND ${normalized}='cash')))`;
}
module.exports.conflictFilter=conflictFilter;
