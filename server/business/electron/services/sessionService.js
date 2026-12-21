const {context}=require('../../platform');
module.exports={current:()=>context.getStore()?.user||null,isSignedIn:()=>!!context.getStore()?.user,mode:()=> 'online'};
