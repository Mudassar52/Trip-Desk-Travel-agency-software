// Apply entity/type filters first, then carry only that scope's prior days.
module.exports = function ledgerWindow(db, base, where, params, from, to) {
  const scope = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const before = from ? db.prepare(base + ' SELECT COALESCE(SUM(debit-credit),0) AS net FROM classified' +
    scope + (scope ? ' AND ' : ' WHERE ') + 'date(entry_date)<date(@startDay)').get({...params,startDay:from}).net : 0;
  if (from) { where.push('date(entry_date)>=date(@startDay)'); params.startDay=from; }
  if (to) { where.push('date(entry_date)<=date(@endDay)'); params.endDay=to; }
  const rows = db.prepare(base + ' SELECT * FROM classified' + (where.length ? ' WHERE '+where.join(' AND ') : '') +
    ' ORDER BY date(entry_date), id').all(params);
  const cents = n => Math.round(Number(n)*100);
  let dr=0, cr=0;
  const opening=cents(before);
  const entries=rows.map(r=>{
    dr+=cents(r.debit); cr+=cents(r.credit);
    return {...r,debit:cents(r.debit)/100,credit:cents(r.credit)/100,running_balance:(opening+dr-cr)/100};
  });
  return {entries,openingBalance:opening/100,totalDebit:dr/100,totalCredit:cr/100,closingBalance:(opening+dr-cr)/100};
};
