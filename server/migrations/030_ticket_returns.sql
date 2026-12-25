-- A paid ticket return leaves the booking and the other travellers active.
ALTER TABLE agency.ticket_events
 ADD COLUMN paid_invoice_id integer REFERENCES agency.invoices(id),
 ADD COLUMN paid_bill_id integer REFERENCES agency.supplier_invoices(id);
CREATE INDEX ticket_return_invoice ON agency.ticket_events(paid_invoice_id) WHERE paid_invoice_id IS NOT NULL;
CREATE INDEX ticket_return_bill ON agency.ticket_events(paid_bill_id) WHERE paid_bill_id IS NOT NULL;
ALTER TABLE agency.refunds ADD COLUMN ticket_event_id integer REFERENCES agency.ticket_events(id),
 ADD COLUMN ticket_credit_id integer UNIQUE REFERENCES agency.credit_notes(id);
CREATE INDEX ticket_payouts ON agency.refunds(ticket_event_id) WHERE ticket_event_id IS NOT NULL;
ALTER TABLE agency.supplier_cancellation_settlements ALTER COLUMN cancellation_id DROP NOT NULL,
 ADD COLUMN ticket_event_id integer UNIQUE REFERENCES agency.ticket_events(id),
 ADD CONSTRAINT settlement_origin CHECK ((cancellation_id IS NULL) <> (ticket_event_id IS NULL));

CREATE VIEW agency.ticket_returns AS
 SELECT e.id,e.event_date,e.paid_invoice_id,e.paid_bill_id,t.ticket_no,t.passenger_name,t.booking_id,i.customer_id,
 e.customer_amount-COALESCE((SELECT SUM(r.refund_amount) FROM agency.refunds r WHERE r.ticket_event_id=e.id),0) AS outstanding
 FROM agency.ticket_events e JOIN agency.tickets t ON t.id=e.ticket_id
 LEFT JOIN agency.invoices i ON i.id=e.paid_invoice_id
 WHERE e.paid_invoice_id IS NOT NULL OR e.paid_bill_id IS NOT NULL;

ALTER VIEW agency.pending_cancellation_credits RENAME TO pending_booking_credits;
CREATE VIEW agency.pending_cancellation_credits AS
 SELECT * FROM agency.pending_booking_credits
 UNION ALL
 SELECT -e.id,i.booking_id,e.event_date,e.outstanding,i.id,i.customer_id,i.invoice_number,i.total,i.tax,i.remaining_amount,
 i.paid_amount,i.invoice_date,e.outstanding,
 COALESCE(ROUND(e.outstanding*LEAST(COALESCE(i.tax,0),i.total)/NULLIF(i.total,0),2),0)
 FROM agency.ticket_returns e JOIN agency.invoices i ON i.id=e.paid_invoice_id WHERE e.outstanding>0;

CREATE OR REPLACE VIEW agency.cancellation_recoveries AS
 SELECT s.id,s.booking_id,s.supplier_id,s.refund_due,s.refund_received,c.cancel_date
 FROM agency.supplier_cancellation_settlements s JOIN agency.booking_cancellations c ON c.id=s.cancellation_id
 WHERE c.accrue_returns AND c.status='Active' AND s.status<>'Reversed' AND s.refund_due>0
 UNION ALL
 SELECT s.id,s.booking_id,s.supplier_id,s.refund_due,s.refund_received,e.event_date
 FROM agency.supplier_cancellation_settlements s JOIN agency.ticket_events e ON e.id=s.ticket_event_id
 WHERE s.status<>'Reversed' AND s.refund_due>0;
