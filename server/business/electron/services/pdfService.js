const {context}=require('../../platform');
function savePdf(html,suggestedName,title){
 context.getStore().pdf={html,suggestedName,title};return {saved:true};
}
function printHtml(html){context.getStore().pdf={html,print:true};return {success:true};}
module.exports={savePdf,saveInvoicePdf:savePdf,printHtml,renderToPdfBuffer(){throw Error('Use the desktop PDF export for this document.')}};
