-- Keep the final refund pointer on the cancellation for older completion checks.
-- Each actual payout has its own refund and PAY number.
ALTER TABLE agency.refunds ADD COLUMN cancellation_id integer REFERENCES agency.booking_cancellations(id);
UPDATE agency.refunds r SET cancellation_id=c.id FROM agency.booking_cancellations c
 WHERE c.refund_id=r.id AND r.booking_id=c.booking_id;
CREATE INDEX refunds_by_cancellation ON agency.refunds(cancellation_id,id) WHERE cancellation_id IS NOT NULL;
CREATE INDEX refunds_by_payment ON agency.refunds(payment_id);

-- Every partial payout opens the invoice by its amount. Only the unpaid
-- refund contributes to the pending credit, so the total credit stays stable.
CREATE OR REPLACE VIEW agency.pending_cancellation_credits AS
WITH pending AS (
 SELECT c.id AS cancellation_id,c.booking_id,c.cancel_date,c.refund_amount-COALESCE((SELECT SUM(r.refund_amount) FROM agency.refunds r WHERE r.cancellation_id=c.id),0) AS refund_amount,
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

