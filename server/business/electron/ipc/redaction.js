const PROFIT_KEYS = new Set([
  'sharedCost', 'cost', 'adult_cost', 'child_cost', 'infant_cost', 'cost_source', 'cost_actual', 'cost_estimated', 'profit', 'gross_profit', 'total_cost', 'cost_breakdown', 'margin_percent',
  'estimated_cost', 'estimated_profit', 'estimated_margin_percent', 'estimated_profit_per_booking', 'actual_supplier_cost', 'actual_profit',
  'expenses', 'cost_price', 'expected_profit','supplier_cost','markup','package_cost'
]);
const PROFIT_CHANNELS = new Set(['customer360:dossier', 'customer360:bookings', 'bookingDossier:get', 'package360:dossier', 'quotations:get', 'quotations:list']);

// Travel service pages (Flights, Hotels, Visa, Transport, Ziyarat/Other): cost needs View Profit, the supplier needs View Supplier Costs.
// Selling price is revenue and stays visible. Done on the way out, so the screen never receives the figures it may not show.
const SERVICE_CHANNELS = /^(flights|hotels|visa|transportation|otherServices):(list|get|listTrips|getDetail|listByBooking|expiringSoon)$/;
const SUPPLIER_KEYS = new Set(['supplier_id', 'supplier_name','sharedCost']);
const SERVICE_COST_KEYS = new Set(['cost', 'adult_cost', 'child_cost', 'infant_cost']);

function hideKeys(node, keys) {
  if (Array.isArray(node)) return node.map((n) => hideKeys(n, keys));
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = keys.has(k) ? null : hideKeys(v, keys);
    return out;
  }
  return node;
}

const SEARCH_MODULE = {
  Customer: 'customers', Traveller: 'travellers', Booking: 'bookings', Invoice: 'invoices', Supplier: 'suppliers',
  Payment: 'payments', Lead: 'leads', Flight: 'flights', Hotel: 'hotels'
};

const blank=node=>hideKeys(node,PROFIT_KEYS);

const can = (user, m, a) => !!(user && user.permissions && user.permissions[m] && user.permissions[m][a]);
const cap = (user, c) => !!(user && user.capabilities && user.capabilities[c]);

/** `result` is the handler's {ok, data} envelope. Returns it unchanged when nothing needs hiding. */
function apply(channel, result, user) {
  if (!result || !result.ok || !result.data || !user) return result;
  let data = result.data;
  if(channel==='tickets:get'||channel==='tickets:list'){
    if(!cap(user,'view_supplier_costs'))data=hideKeys(data,new Set(['supplier_id','supplier_name','supplier_cost','cost','supplier_amount','paid_bill_id','supplier_remaining','settlement_id','airline_commission','supplier_credit_note_id']));
    if(!cap(user,'view_profit')||!cap(user,'view_supplier_costs'))data=hideKeys(data,new Set(['profit']));
  }
  if (PROFIT_CHANNELS.has(channel) && !cap(user, 'view_profit')) data = blank(data);
  if (SERVICE_CHANNELS.test(channel)) {
    if (!cap(user, 'view_profit')) data = hideKeys(data, SERVICE_COST_KEYS);
    if (!cap(user, 'view_supplier_costs')) data = hideKeys(data, SUPPLIER_KEYS);
  }
  const view=m=>can(user,m,'view');
  // Payment entry needs a destination, not a bank statement.
  if(channel==='bankAccounts:list'||channel==='cashAccounts:list'){
    const module=channel==='bankAccounts:list'?'bank_accounts':'cash_accounts';
    if(!view(module))data=data.filter(a=>a.status==='Active').map(({id,account_name,status})=>({id,account_name,status}));
  }
  if(channel.startsWith('cancellations:')){
    const hidden=new Set();
    if(!cap(user,'view_profit'))['net_profit','net_profit_margin','cancellation_profit'].forEach(k=>hidden.add(k));
    if(!cap(user,'view_supplier_costs')){
      for(const k of ['cost','suppliers','supplier_ids','supplier_id','supplier_name','supplier_charge',
        'supplier_refund','supplier_refund_expected','supplier_refund_receivable','supplier_bills_reduced',
        'supplier_cancellation_expenses','supplier_cancellation_charges','lines_json'])hidden.add(k);
    }
    if(!view('payments')&&!view('refunds')){
      for(const k of ['customer_paid','customer_paid_at_cancellation','total_refund_paid','refund_paid','pending_refunds',
        'refund_remaining','pending_customer_refunds','still_owed_by_customer','outstanding_cancellation_charges'])hidden.add(k);
    }
    if(!view('invoices'))for(const k of ['net_sales','active_booking_sales','gross_booking_sales','cancellation_revenue_kept'])hidden.add(k);
    if(hidden.size)data=hideKeys(data,hidden);
  }
  if(channel==='customer360:dossier'){
    const s=data.summary;
    if(!view('bookings'))s.bookings=s.travel={};
    if(!view('payments'))s.payments=s.advance={};
    if(!view('invoices'))s.invoices={};
    if(!view('payments')||!view('invoices'))s.outstanding_balance=null;
    if(!view('invoices')||!cap(user,'view_profit'))s.profitability={};
  }
  if(channel==='customer360:bookings'&&!view('payments'))
    data=hideKeys(data,new Set(['paid','advance','outstanding','payment_status']));
  const costs=cap(user,'view_supplier_costs');
  if(channel==='customers:get'){
    if(!view('invoices'))data.invoicesCount=data.outstanding=null;
    if(!view('bookings'))data.bookingsCount=null;
    if(!view('documents'))data.documentsCount=null;
  }
  if(/^bookings:(list|get|listByCustomer)$/.test(channel)){
    if(!view('payments'))data=hideKeys(data,new Set(['paid_amount','remaining_amount']));
    if(!view('travellers'))data=hideKeys(data,new Set(['traveller_names','travellers_count']));
    if(!view('customers'))data=hideKeys(data,new Set(['customer_phone']));
    if(!costs||!cap(user,'view_profit'))for(const row of data.rows||[].concat(data)){
      if(row.package_snapshot)try{
        const snapshot=JSON.parse(row.package_snapshot);
        row.package_snapshot=JSON.stringify({package_name:snapshot.package_name});
      }catch{row.package_snapshot=null;}
    }
  }
  if(/^(packages|umrah:packages|hajj:packages):(list|get|options|optionsByType)$/.test(channel)){
    if(!costs)data=blank(data);
    else if(!cap(user,'view_profit'))data=hideKeys(data,new Set(['estimated_profit','profit','markup','margin_percent','estimated_margin_percent']));
  }
  if(channel==='package360:dossier'){
    if(!view('bookings')){data.bookings=[];data.summary.bookings=data.summary.sold={};}
    if(!view('payments'))data=hideKeys(data,new Set(['paid','outstanding','collected']));
    if(!costs){
      data.summary.suppliers=[];
      data=hideKeys(data,SUPPLIER_KEYS);
      if(data.header?.components)data.header.components=blank(data.header.components);
    }
  }
  if((channel.startsWith('supplier360:')||channel==='package360:dossier')&&!view('customers'))
    data=hideKeys(data,new Set(['customer_name','customer_id']));
  if(channel==='supplier360:dossier'){
    const s=data.summary;
    if(!costs||!view('supplier_invoices')){s.invoices={};s.cost_check=null;}
    if(!costs||!view('supplier_payments'))s.payments={};
    if(!costs||!view('supplier_ledger'))s.ledger_balance=data.header.opening_balance=null;
    if(!costs||!view('bookings')){s.services={};s.cost_check=null;data.serviceTypes=[];}
    if(!cap(user,'view_profit'))data=hideKeys(data,new Set(['service_profit','service_selling','margin_percent','selling']));
  }
  if(channel==='supplier360:bookings'||channel==='supplier360:services'){
    if(!view('supplier_invoices'))data=hideKeys(data,new Set(['invoiced','payable']));
    if(!view('supplier_payments'))data=hideKeys(data,new Set(['paid','payable']));
    if(!cap(user,'view_profit'))data=hideKeys(data,new Set(['profit','selling_price','service_selling']));
  }
  if(channel==='bookingDossier:get'){
    if(data.sharedServices)data.sharedServices=data.sharedServices.filter(s=>view(s.table==='visa_applications'?'visa':s.table));
    for(const k of ['travellers','flights','hotels','visa','transport','ziyarat','suppliers','invoices','payments','documents']){
      if(!view(({transport:'transportation',ziyarat:'other_services'})[k]||k))data[k]=[];
    }
    if(!view('customers'))data.header.customer=null;
    if(!view('payments')){data.advances=null;data.outstanding={};}
    if(!view('invoices'))data.payments=hideKeys(data.payments,new Set(['invoice_number','invoice_id']));
    if(!cap(user,'view_profit'))data.profit={};
    if(!cap(user,'view_supplier_costs')){
      // Match package catalogue access even when this user may see aggregate profit.
      if(data.header.package_snapshot)data.header.package_snapshot=blank(data.header.package_snapshot);
      data.supplierCosts=null;
      data.suppliers=[];
      data=hideKeys(data,SUPPLIER_KEYS);
    }
  }
  if (channel === 'search:query' && data.groups) {
    data = { ...data, groups: data.groups.filter((g) => !SEARCH_MODULE[g.category] || can(user, SEARCH_MODULE[g.category], 'view')) };
  }
  return data === result.data ? result : { ...result, data };
}

module.exports = { apply, blank, PROFIT_KEYS };
