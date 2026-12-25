function rules(b){
 let snap=b.package_snapshot
 if(typeof snap==='string'){try{snap=JSON.parse(snap)}catch{snap=null}}
 const plan=snap?.fares?.plan
 const local=!snap&&!b.package_snapshot&&!b.group_id&&['Hotel','Flight','Transportation','Custom','Tour'].includes(b.booking_type)&&b.manual_travel_region==='Domestic'
 const has=table=>!!snap?.components?.some(c=>require('./packageService').COMPONENT_TYPE_GROUPS[c.component_type]?.table===table)
 const pilgrimage=['Umrah','Hajj'].includes(b.booking_type)
 return {plan,passport:pilgrimage||has('visa_applications')||(!local&&plan?.region!=='Domestic')||snap?.components?.some(c=>c.component_type==='International Flight'),
 visa:snap?has('visa_applications'):pilgrimage||b.booking_type==='Visa',
 flight:snap?has('flights'):b.booking_type==='Flight',
 hotel:snap?has('hotels'):b.booking_type==='Hotel',
 transport:snap?has('transportation'):b.booking_type==='Transportation',
 independent:(pilgrimage||plan?.independent)&&!!snap&&!has('visa_applications')}
}
module.exports=rules
