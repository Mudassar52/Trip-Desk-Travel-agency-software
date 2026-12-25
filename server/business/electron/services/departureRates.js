const { round2 } = require('./money');
function version(db, id) {
  const pkg = require('./packageService').get(id);
  db.prepare('INSERT INTO package_versions(package_id,actor,snapshot) VALUES (?,?,?)').run(
    id,
    require('./sessionService').current()?.username,
    JSON.stringify(pkg),
  );
}
function save(db, id, p, hide) {
  const old = db.prepare('SELECT sale_basis,cost_basis,fares FROM packages WHERE id=?').get(id);
  const rates = { ...old.fares };
  for (const k of ['Child', 'Infant', 'Single','Extra bed','Double', 'Triple', 'Quad']) {
    const v = p.fares?.[k];
    if (v === undefined) continue;
    if (v === null || v === '') {
      delete rates[k];
      continue;
    }
    if (!Number.isFinite(+v) || +v < 0 || +v > 1e10 || round2(v) !== +v) throw Error('Invalid fare for ' + k);
    rates[k] = +v;
  }
  if (p.fares?.plan !== undefined) {
    if(hide&&JSON.stringify(p.fares.plan)!==JSON.stringify(old.fares.plan)) throw Error('Cost access required to change costing rules.');
    const plan=p.fares.plan;
    if(!['Domestic','International'].includes(plan.region)||!Array.isArray(plan.lines)||plan.lines.length!==p.components.length)throw Error('Review the trip region and service units.');
    if(plan.region==='Domestic'&&(['Umrah','Hajj'].includes(p.package_type)||p.components.some(c=>['Visa','International Flight'].includes(c.component_type))))throw Error('Choose International for this trip.');
    if(!/^[A-Z]{3}$/.test(plan.currency))throw Error('Use a three-letter currency code.');
    if(plan.currency===require('./currencyService').getCurrency()&&+plan.rate!==1)throw Error('Use rate 1 for agency currency.');
    require('./estimate.mjs').estimate(p,1,null,plan.lines.map((_,i)=>i));
    rates.plan=plan;
  }
  db.prepare('UPDATE packages SET sale_basis=?,cost_basis=?,fares=? WHERE id=?').run(
    p.sale_basis ?? old.sale_basis,
    hide ? old.cost_basis : (p.cost_basis ?? old.cost_basis),
    JSON.stringify(rates),
    id,
  );
  version(db, id);
}
// Assign any leftover paisas in stable passenger order. Never round each share independently.
function share(value, n, i) {
  const cents = Math.round(value * 100);
  return (Math.floor(cents / n) + (i < cents % n ? 1 : 0)) / 100;
}
function quote(pkg, party) {
  if (!Array.isArray(party) || !party.length || party.length > 50) throw Error('Choose 1–50 passengers.');
  const detailed=pkg.fares?.plan&&require('./estimate.mjs').estimate(pkg,party.length,party);
  const rows = party.map(({ kind, sharing, seat, customer_id }, i) => {
    if (!['Adult', 'Child', 'Infant'].includes(kind) || !['', 'Single','Extra bed','Double', 'Triple', 'Quad'].includes(sharing))
      throw Error('Check age band and room type.');
    let price =
      pkg.sale_basis === 'Total'
        ? share(pkg.selling_price, party.length, i)
        : round2((pkg.fares[kind] ?? pkg.selling_price) + (pkg.fares[sharing] ?? 0));
    let components = pkg.components.map((c) => ({
      ...c,
      cost: pkg.cost_basis === 'Person' ? c.cost : share(c.cost, party.length, i),
      selling_price: pkg.sale_basis === 'Person' ? c.selling_price : share(c.selling_price, party.length, i),
    }));
    if(detailed){
      components=detailed.components.flatMap(c=>{

        const band=['Adult','Child','Infant'].includes(c.basis);
        if(band&&c.basis!==kind)return [];
        const peers=band?party.filter(x=>x.kind===kind):party;
        const idx=peers.indexOf(party[i]);
        return [{...c,cost:c.shared?c.cost:share(c.cost,peers.length,idx),selling_price:share(c.selling_price,peers.length,idx)}];
      });
      // Compute gross fares first. A free infant must never absorb a discount.
      if(pkg.fares.plan.auto) price=round2(components.reduce((n,c)=>n+c.selling_price,0));
      else if(pkg.sale_basis==='Person') price=round2(price*pkg.fares.plan.rate);
      else price=share(round2(detailed.sales+detailed.discount),party.length,i);
    }
    const cost = round2(components.reduce((a, c) => a + (c.shared && i ? 0 : c.cost), 0));
    return {
      kind,
      sharing,
      customer_id: +customer_id,
      lap: kind === 'Infant' && seat === false ? 1 : 0,
      price,
      cost,
      components,
    };
  });
  if (detailed) {
    rows.forEach((row,i)=>{
      row.supplement=share(detailed.supplement,rows.length,i);
      row.discount=share(detailed.discount,rows.length,i);
    });
    const gross=rows.map(x=>BigInt(Math.round(x.price*100)));
    const total=gross.reduce((a,n)=>a+n,0n);
    const net=BigInt(Math.round(detailed.sales*100));
    if(!total && net)rows.forEach((x,i)=>x.price=share(detailed.sales,rows.length,i));
    let running=0n, assigned=0n;
    rows.forEach((x,i)=>{
      running+=gross[i];
      const cumulative=total?(running*net+total/2n)/total:0n;
      if(total)x.price=Number(cumulative-assigned)/100;
      assigned=cumulative;
    });
  }
  return rows;
}
module.exports = { save, quote, version };
