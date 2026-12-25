/**
 * Keeps a lead's stage in step with what happens to its quotations, so nobody has to move it by hand and the
 * pipeline always tells the truth:
 *
 *   quotation Sent      -> lead "Quotation Sent"   (only moves forward)
 *   quotation Accepted  -> lead "Negotiation"      (customer said yes, booking not made yet)
 *   quotation Rejected  -> lead "Lost"             (only when the lead has no other open quotation)
 *   quotation -> booking -> lead "Won"
 *
 * Stages never move backwards automatically, and a Won lead is never touched. Every automatic move is written to
 * the lead's activity log so it is clear it was the system, and why.
 */
const ORDER = ['New', 'Contacted', 'Qualified', 'Quotation Sent', 'Negotiation', 'Won'];

function rank(status) { return ORDER.indexOf(status); }

const autoWork = require('./workflowAutomation');

function setStatus(db, lead, next, reason) {
  db.prepare(`UPDATE leads SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(next, lead.id);
  db.prepare(`INSERT INTO lead_activities (lead_id, activity_type, description) VALUES (?, 'StatusChange', ?)`)
    .run(lead.id, `Status changed from "${lead.status}" to "${next}" (automatic: ${reason})`);
  autoWork.onLeadStatus(db, lead.id, next);
}

/** Moves the lead forward to `target`; never backwards, never off Won. A Lost lead that gets a new quote is reopened. */
function advance(db, leadId, target, reason) {
  if (!leadId) return;
  const lead = db.prepare('SELECT id, status FROM leads WHERE id = ?').get(leadId);
  if (!lead || lead.status === 'Won' || lead.status === target) return;
  if (lead.status === 'Lost' || rank(lead.status) < rank(target)) setStatus(db, lead, target, reason);
}

/** Called by quotationService whenever a quotation's status changes (or is created with a status). */
function onQuotationStatus(db, quotation, status) {
  if (!quotation || !quotation.lead_id) return;
  const ref = quotation.quotation_number || `#${quotation.id}`;
  if (status === 'Sent') advance(db, quotation.lead_id, 'Quotation Sent', `quotation ${ref} sent`);
  else if (status === 'Accepted') advance(db, quotation.lead_id, 'Negotiation', `quotation ${ref} accepted by customer`);
  else if (status === 'Converted') advance(db, quotation.lead_id, 'Won', `quotation ${ref} became a booking`);
  else if (status === 'Rejected') {
    const open = db.prepare(
      `SELECT 1 FROM quotations WHERE lead_id = ? AND id <> ? AND status IN ('Draft','Sent','Accepted','Converted') LIMIT 1`
    ).get(quotation.lead_id, quotation.id);
    const lead = db.prepare('SELECT id, status FROM leads WHERE id = ?').get(quotation.lead_id);
    if (!open && lead && lead.status !== 'Won' && lead.status !== 'Lost') setStatus(db, lead, 'Lost', `quotation ${ref} rejected and no other open quotation`);
  }
}

module.exports = { ORDER, advance, onQuotationStatus };
