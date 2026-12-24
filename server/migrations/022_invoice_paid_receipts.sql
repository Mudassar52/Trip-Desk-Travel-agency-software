-- Recover the plain Paid Amount field only. Migration 021 already posted
-- its credit. Link that exact entry, never debit/credit any account again.
SET LOCAL search_path TO agency,public;
LOCK TABLE invoices, payments, ledger_entries, advance_applications, credit_notes, bookings IN SHARE ROW EXCLUSIVE MODE;
WITH funds AS (
 SELECT invoice_id, sum(CASE WHEN payment_type='Refund' THEN -amount ELSE amount END) AS net
 FROM payments WHERE invoice_id IS NOT NULL GROUP BY invoice_id
), advances AS (
 SELECT invoice_id,sum(amount) AS applied FROM advance_applications GROUP BY invoice_id
), notes AS (
 SELECT invoice_id,sum(amount) AS amount FROM credit_notes
 WHERE party_type='customer' AND note_type='Credit' AND status='Active' GROUP BY invoice_id
), balance AS (
 SELECT invoice_id, min(customer_id) AS first_party,max(customer_id) AS last_party,
        sum(debit-credit) AS net FROM ledger_entries WHERE invoice_id IS NOT NULL GROUP BY invoice_id
), limits AS (
 SELECT greatest(coalesce((SELECT left(value,10) FROM settings WHERE key='books_locked_through'),''),
                 coalesce((SELECT max(left(close_date,10)) FROM year_end_closes),'')) AS locked
), candidates AS (
 SELECT i.id,i.invoice_number,i.customer_id,i.booking_id,i.currency,l.id AS entry_id,l.credit AS amount,
        agency.day(i.invoice_date) AS paid_day
 FROM invoices i
 JOIN ledger_entries l ON l.invoice_id=i.id AND l.customer_id=i.customer_id
 JOIN balance b ON b.invoice_id=i.id
 LEFT JOIN funds f ON f.invoice_id=i.id
 LEFT JOIN advances a ON a.invoice_id=i.id
 LEFT JOIN notes n ON n.invoice_id=i.id
 CROSS JOIN limits
 WHERE i.status IN ('Paid','Partially Paid') AND i.paid_amount>0
   AND coalesce(trim(i.payment_lines),'') IN ('','[]')
   AND i.total>=i.paid_amount AND round(i.total-i.paid_amount,2)=round(i.remaining_amount,2)
   AND agency.day(i.invoice_date)>limits.locked AND agency.day(i.invoice_date)<=agency.day('now')
   AND l.description='Invoice adjustment '||i.invoice_number||' (legacy reconciliation)'
   AND l.payment_id IS NULL AND l.debit=0 AND l.credit>0
   AND b.first_party=i.customer_id AND b.last_party=i.customer_id
   AND round(b.net,2)=round(i.remaining_amount+coalesce(a.applied,0),2)
   AND l.credit=round(i.paid_amount-coalesce(f.net,0)-coalesce(a.applied,0)-coalesce(n.amount,0),2)
   AND l.credit<=i.total
   AND NOT EXISTS (SELECT 1 FROM ledger_entries x WHERE x.invoice_id=i.id AND x.id<>l.id AND x.description=l.description)
   AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id=i.id AND p.customer_id<>i.customer_id)
   AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.customer_id=i.customer_id AND p.invoice_id IS NULL
                    AND p.booking_id IS NULL AND p.amount=l.credit AND p.payment_type NOT IN ('Refund','Advance'))
   AND (i.booking_id IS NULL OR (
     EXISTS (SELECT 1 FROM bookings k WHERE k.id=i.booking_id AND k.customer_id=i.customer_id AND k.status<>'Cancelled')
     AND NOT EXISTS (SELECT 1 FROM invoices j WHERE j.booking_id=i.booking_id AND j.id<>i.id AND j.paid_amount>0)
     AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.booking_id=i.booking_id AND p.invoice_id IS NULL)))
), recovered AS (
 INSERT INTO payments(customer_id,booking_id,invoice_id,payment_date,amount,payment_method,payment_type,reference,notes,currency)
 SELECT customer_id,booking_id,id,paid_day||' 00:00:00',amount,'Other','Partial',
        'LEGACY-PAID-'||id,'Recovered invoice Paid Amount. Invoice date used. No bank or cash account assigned.',currency
 FROM candidates ORDER BY id
 RETURNING id,invoice_id,amount
), linked AS (
 UPDATE ledger_entries l SET payment_id=r.id,description='Recovered Paid Amount - Invoice '||c.invoice_number
 FROM candidates c JOIN recovered r ON r.invoice_id=c.id WHERE l.id=c.entry_id
 RETURNING l.payment_id,l.invoice_id,l.credit
)
INSERT INTO audit_logs(action,record_type,record_id,description)
 SELECT 'Legacy invoice receipt linked','payment',payment_id,
        'Paid Amount '||credit||' on invoice #'||invoice_id||'. Existing ledger credit linked. No bank or cash posting.'
 FROM linked;
