const gemini=require('./emailAiService');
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

async function report({day,explain=false}={}){
  if(typeof day!=='string'||!/^\d{4}-\d\d-\d\d$/.test(day)||!Number.isFinite(Date.parse(day))||new Date(day).toISOString().slice(0,10)!==day)
    throw Error('Choose a valid report date.');
  const data=totals(statements.buildJournal({dateTo:day}),day);
  if(explain!==true) return data;
  try{
    const settings=gemini.getAiSettings();
    if(!settings.travelEnabled || !settings.hasKey) throw Error('Gemini disabled');
    const r=await gemini.structuredRequest({
      systemInstruction:{parts:[{text:'Explain this single-day accrual result to an agency owner in plain English. Use two short sentences, one describing profitability and one suggesting what to verify. Do not repeat figures or dates, infer causes, assume cash balances or give tax advice.'}]},
      contents:[{role:'user',parts:[{text:JSON.stringify(data)}]}],
      generationConfig:{temperature:0,responseMimeType:'application/json',responseSchema:{type:'OBJECT',properties:{explanation:{type:'STRING'}},required:['explanation']}}
    });
    const c=r.candidates?.[0];
    if(c?.finishReason && c.finishReason!=='STOP') throw Error();
    const {explanation}=JSON.parse(c.content.parts.filter(p=>!p.thought).map(p=>p.text).join(''));
    if(typeof explanation!=='string'||!explanation.trim()||explanation.length>650||/\p{N}/u.test(explanation)) throw Error();
    return {...data,explanation};
  }catch{return {...data,warning:'Gemini explanation unavailable. Check the Gemini AI switch, key and quota. Ledger totals are still available.'};}
}
module.exports={report,totals};
