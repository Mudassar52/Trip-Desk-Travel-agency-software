module.exports=function dashboard(channel,user,data){
 const view=m=>!!user.permissions[m]?.view;
 const costs=user.capabilities.view_supplier_costs;
 if(channel==='dashboard:getMonthlyFinancials')return data.map(r=>({...r,sales:view('invoices')?r.sales:null,payments:view('payments')?r.payments:null,expenses:view('expenses')?r.expenses:null,supplierCost:costs?r.supplierCost:null,profit:user.capabilities.view_profit?r.profit:null}));
 if(channel==='dashboard:getActionRequired')return data.filter(r=>view(String(r.route||'').slice(1)));
 if(channel==='dashboard:getCalendarEvents'){
   const tags={Departure:'bookings',Arrival:'bookings','Hotel Check-in':'hotels','Hotel Check-out':'hotels','Visa Expiry':'visa',Payment:'payments','Follow-up':'followups'};
   return Object.fromEntries(Object.entries(data).map(([day,rows])=>[day,rows.filter(e=>view(tags[e.type]))]));
 }
 const out={...data};
 const fields={customers:'totalCustomers',bookings:'totalBookings activeBookings upcomingTrips newBookingsThisMonth bookingsByServiceType bookingStatus destinationPerformance departures',invoices:'totalSales totalOutstanding customerReceivables thisMonthSales pendingPaymentsCount pendingPayments',payments:'totalReceived customerPayments todayPayments',expenses:'totalExpenses',supplier_invoices:'totalPurchaseCost supplierPayables pendingSupplierPaymentsCount',supplier_payments:'supplierPayments',visa:'pendingVisas',flights:'upcomingFlights flights',hotels:'hotelCheckIns hotelCheckOuts',transportation:'transportToday',tours:'upcomingTours tours',umrah:'umrahGroups',hajj:'hajjGroups',leads:'newLeadsThisMonth',cash_accounts:'cashBalance',bank_accounts:'bankBalance'};
 for(const [key,keys] of Object.entries(fields))if(!view(key)||(key.startsWith('supplier')&&!costs))for(const f of keys.split(' '))if(f in out)out[f]=Array.isArray(out[f])?[]:null;
 if(!user.capabilities.view_profit)for(const f of ['estimatedProfit','actualProfit','thisMonthProfit','provisionalCost'])if(f in out)out[f]=null;
 if(!costs)delete out.provisionalCost;
 if('receivablesVsPayables' in out&&(!view('invoices')||!view('supplier_invoices')||!costs))out.receivablesVsPayables=[];
 return out;
};
