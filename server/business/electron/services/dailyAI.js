
const statements=require('./financialStatementsService');

function totals(journal,day){
  let income=0,expenses=0;
  for(const line of journal.lines){
    if(line.date!==day || line.source==='Year-End Close') continue;
    const cents=Math.round(line.credit*100)-Math.round(line.debit*100);
    if(line.type==='Revenue') income+=cents;
    if(line.type==='Expense') expenses-=cents;
  }
  return {day,currency:journal.base,income:income/100,expenses:expenses/100,profit:(income-expenses)/100};
}

async function report({day}={}){
  if(typeof day!=='string'||!/^\d{4}-\d\d-\d\d$/.test(day)||!Number.isFinite(Date.parse(day))||new Date(day).toISOString().slice(0,10)!==day)
    throw Error('Choose a valid report date.');
  const data=totals(statements.buildJournal({dateTo:day}),day);
  return data;
}
module.exports={report,totals};
