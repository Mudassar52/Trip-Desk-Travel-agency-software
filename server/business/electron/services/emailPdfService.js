const { getDb } = require('../../src/database/db');
const attachments = require('./emailAttachmentService');

/**
 * PDF attachments for emails (Email project, Phase 5): the invoice or quotation PDF is made from the SAME html the app already uses for its own
 * "Save PDF" button (invoiceService.buildInvoiceHtml / quotationDocumentService.buildQuotationHtml), rendered by the existing pdfService
 * (a hidden Electron window). The renderer can be replaced in tests; in production it is the real Electron renderer.
 */
let renderer = null;
function _useRendererForTests(f) { renderer = f; }
const render = (html) => (renderer ? renderer(html) : require('./pdfService').renderToPdfBuffer(html));

/** Returns { fileName, buffer } for an invoice or quotation. Throws a plain message when it cannot be produced. */
async function build(kind, id) {
  let html; let name;
  if (kind === 'invoice') {
    const invoiceService = require('./invoiceService');
    let inv; try { inv = invoiceService.get(id); } catch (_) { inv = null; }
    if (!inv) throw new Error('The invoice does not exist.');
    html = invoiceService.buildInvoiceHtml(id); name = `${inv.invoice_number}.pdf`;
  } else if (kind === 'quotation') {
    const q = getDb().prepare('SELECT quotation_number FROM quotations WHERE id = ?').get(id); if (!q) throw new Error('The quotation does not exist.');
    html = require('./quotationDocumentService').buildQuotationHtml(id); name = `${q.quotation_number}.pdf`;
  } else throw new Error('Unknown document type.');
  let buffer;
  try { buffer = await render(html); } catch (e) { throw new Error(`The PDF could not be created (${e.message}).`); }
  buffer = Buffer.from(buffer);
  if (!buffer.length) throw new Error('The PDF could not be created (empty result).');
  return { fileName: name, buffer };
}

/** For Compose: attach the PDF of the selected invoice / quotation to a draft. */
async function attachToDraft(messageId, kind, id) {
  const { fileName, buffer } = await build(kind, id);
  return attachments.addBuffer(messageId, fileName, buffer);
}

module.exports = { build, attachToDraft, _useRendererForTests };
