-- Preserve the reporting basis of cancellations recorded before this deployment.
ALTER TABLE agency.booking_cancellations ADD COLUMN accrue_returns boolean NOT NULL DEFAULT false;

-- A deferred refund leaves the original invoice intact for payout validation.
-- Reflect its pending credit until the actual credit note replaces it.
CREATE VIEW agency.pending_cancellation_credits AS
WITH pending AS (
 SELECT c.id AS cancellation_id,c.booking_id,c.cancel_date,c.refund_amount,
        i.id AS invoice_id,i.customer_id,i.invoice_number,i.total,i.tax,i.remaining_amount,
        GREATEST(i.paid_amount-COALESCE((SELECT SUM(n.amount) FROM agency.credit_notes n
         WHERE n.invoice_id=i.id AND n.status='Active' AND n.note_type='Credit'),0),0) AS paid,
        i.invoice_date
 FROM agency.booking_cancellations c JOIN agency.invoices i ON i.booking_id=c.booking_id
 WHERE c.accrue_returns AND c.status='Active' AND c.refund_id IS NULL AND c.refund_amount>0
   AND i.status<>'Cancelled'
), allocated AS (
 SELECT p.*,remaining_amount+LEAST(paid,GREATEST(0,refund_amount-COALESCE(SUM(paid) OVER
   (PARTITION BY cancellation_id ORDER BY (paid>=refund_amount) DESC,invoice_date,invoice_id
    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0))) AS amount
 FROM pending p
)
SELECT *,COALESCE(ROUND(amount*LEAST(COALESCE(tax,0),total)/NULLIF(total,0),2),0) AS tax_amount
FROM allocated WHERE amount>0;

CREATE VIEW agency.cancellation_recoveries AS
SELECT s.id,s.booking_id,s.supplier_id,s.refund_due,s.refund_received,c.cancel_date
FROM agency.supplier_cancellation_settlements s JOIN agency.booking_cancellations c ON c.id=s.cancellation_id
WHERE c.accrue_returns AND c.status='Active' AND s.status<>'Reversed' AND s.refund_due>0;

CREATE VIEW agency.cancellation_cost_credits AS
SELECT id,booking_id,refund_due AS amount,cancel_date AS d FROM agency.cancellation_recoveries
UNION ALL
SELECT -r.id,r.booking_id,r.amount,r.receipt_date FROM agency.supplier_refund_receipts r
WHERE r.status='Active' AND NOT EXISTS (SELECT 1 FROM agency.cancellation_recoveries s WHERE s.id=r.settlement_id);
