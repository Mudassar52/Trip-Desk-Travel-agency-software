export const bases=['Passenger','Adult','Child','Infant','Room','Night','Vehicle','Day','Service','Booking','Fixed group']
export function estimate(pkg,n,party,extras=[]){
 const plan=pkg.fares?.plan||{}, rate=Number(plan.rate??1)
 if(!(rate>0&&rate<=1e8)||!Number.isInteger(n)||n<0||n>100000)throw Error('Check exchange rate and passenger count.')
 const cents=x=>{
  const a=Math.round((Number(x)*rate+Number.EPSILON)*100)
  if(!Number.isSafeInteger(a)||a<0)throw Error('Check service amounts.')
  return a
 }
 const count={Passenger:n,Adult:party?0:n,Child:0,Infant:0}
 if(party)for(const p of party)count[p.kind]++
 let cost=0,sales=0,fixed=0
 const components=[]
 const keys=new Set()
 for(const [i,c] of pkg.components.entries()){
  const r=plan.lines?.[i]||{}
  if(r.optional&&!extras.includes(i))continue
  const basis=r.basis||(pkg.cost_basis==='Person'?'Passenger':'Booking'), q=Number(r.qty??1)
  if(!bases.includes(basis)||!Number.isInteger(q)||q<=0)throw Error('Check unit basis and quantity.')
  const units=q*(count[basis]??(basis==='Night'?Number(c.nights||1):1))
  const value=cents((c.cost||0)*units),sell=cents((c.selling_price||0)*units)
  const shared=basis==='Fixed group'?String(r.key||'').trim().toLowerCase():null
  if(shared!==null&&(!shared||keys.has(shared)))throw Error('Give each shared group cost a unique service ID.')
  if(shared)keys.add(shared)
  cost+=value
  if(!(basis in count))fixed+=value
  if(plan.auto||r.optional)sales+=sell
  if(units)components.push({...c,basis,units,shared,lineIndex:i,service_date:r.date||null,cost:value/100,selling_price:sell/100})
 }
 if(!pkg.components.length){
  cost=cents((pkg.supplier_cost||0)*(pkg.cost_basis==='Person'?n:1))
  if(pkg.cost_basis!=='Person')fixed=cost
 }
 if(!plan.auto&&n){
  const base=Number(pkg.selling_price||0)
  sales+=pkg.sale_basis==='Person'?(party?party.reduce((a,p)=>a+cents(Number(pkg.fares?.[p.kind]??base)+Number(pkg.fares?.[p.sharing]||0)),0):cents(base)*n):cents(base)
 }
 let supplement=0
 if(Number(plan.seasonAmount||0)!==0){
  const valid=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d
  if(!valid(plan.seasonFrom)||!valid(plan.seasonTo)||plan.seasonTo<plan.seasonFrom)throw Error('Check the seasonal date range.')
  const fee=cents(plan.seasonAmount)
  const departure=String(pkg.departure_date||'').slice(0,10)
  if(n&&departure>=plan.seasonFrom&&departure<=plan.seasonTo)supplement=fee
  sales+=supplement
 }
 if(!n)sales=0
 const discount=n?cents(plan.discount||0):0
 if(discount>sales||!Number.isSafeInteger(cost+sales))throw Error('Check sale and discount.')
 sales-=discount
 return {supplement:supplement/100,sales:sales/100,cost:cost/100,fixed:fixed/100,profit:(sales-cost)/100,discount:discount/100,components}
}
export function forecast(pkg,n){
 const x=estimate(pkg,n),a=estimate(pkg,1),b=estimate(pkg,2),delta=Math.round((b.profit-a.profit)*100)
 return {...x,breakEven:a.profit>=0?1:delta<=0?null:1+Math.ceil(-Math.round(a.profit*100)/delta)}
}
