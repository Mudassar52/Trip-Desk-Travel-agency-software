-- Append corrections only. Never infer a bank deposit or refund from an old invoice.
-- Keep booking duplicates, changed owners and ambiguous unlinked funds for manual review.
SET LOCAL search_path TO agency,public;
WITH net AS (
 SELECT invoice_id,customer_id,sum(debit-credit) AS balance
 FROM ledger_entries WHERE invoice_id IS NOT NULL GROUP BY invoice_id,customer_id
), expected AS (
 SELECT i.*,CASE WHEN i.status='Cancelled' THEN
   -coalesce((SELECT sum(CASE WHEN payment_type='Refund' THEN -amount ELSE amount END)
              FROM payments WHERE invoice_id=i.id),0)
 ELSE i.remaining_amount + coalesce((SELECT sum(amount) FROM advance_applications WHERE invoice_id=i.id),0)
 END AS target
 FROM invoices i
 WHERE NOT EXISTS (SELECT 1 FROM net n WHERE n.invoice_id=i.id AND n.customer_id<>i.customer_id)
 AND (i.status='Cancelled' OR i.booking_id IS NULL OR (
  NOT EXISTS(SELECT 1 FROM invoices j WHERE j.booking_id=i.booking_id AND j.id<>i.id AND j.paid_amount>0)
  AND NOT EXISTS(SELECT 1 FROM payments p WHERE p.booking_id=i.booking_id AND p.invoice_id IS NULL)))
 AND NOT (i.status='Cancelled' AND EXISTS (SELECT 1 FROM credit_notes c WHERE c.invoice_id=i.id AND c.status='Active'))
), diff AS (
 SELECT i.customer_id,i.id,i.invoice_number,round(i.target-n.balance,2) AS delta
 FROM expected i JOIN net n ON n.invoice_id=i.id AND n.customer_id=i.customer_id
), prior AS (
 SELECT DISTINCT ON(customer_id) customer_id,running_balance FROM ledger_entries ORDER BY customer_id,id DESC
)
INSERT INTO ledger_entries(customer_id,invoice_id,description,debit,credit,running_balance)
SELECT d.customer_id,d.id,'Invoice adjustment '||d.invoice_number||' (legacy reconciliation)',
 greatest(delta,0),greatest(-delta,0),p.running_balance+sum(delta) OVER(PARTITION BY d.customer_id ORDER BY d.id)
FROM diff d JOIN prior p USING(customer_id) WHERE delta<>0 ORDER BY d.customer_id,d.id;
UPDATE invoices SET remaining_amount=0 WHERE status='Cancelled' AND remaining_amount<>0;

WITH diff AS (
 SELECT s.id,round(s.opening_balance-coalesce(sum(l.debit-l.credit),0),2) AS delta
 FROM suppliers s LEFT JOIN supplier_ledger_entries l ON l.supplier_id=s.id AND l.description='Opening balance'
 GROUP BY s.id,s.opening_balance
)
INSERT INTO supplier_ledger_entries(supplier_id,description,debit,credit,running_balance)
SELECT d.id,'Opening balance adjustment (legacy reconciliation)',greatest(delta,0),greatest(-delta,0),
 coalesce((SELECT running_balance FROM supplier_ledger_entries WHERE supplier_id=d.id ORDER BY id DESC LIMIT 1),0)+delta
FROM diff d WHERE delta<>0;
