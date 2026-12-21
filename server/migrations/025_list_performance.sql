-- Match the default order of paginated lists and cancellation refund lookups.
CREATE INDEX customers_recent_page ON agency.customers(created_at DESC, id DESC);
CREATE INDEX refunds_booking_posted ON agency.refunds(booking_id, id, created_at);
CREATE INDEX ledger_customer_latest ON agency.ledger_entries(customer_id, id DESC);
CREATE INDEX ledger_supplier_latest ON agency.supplier_ledger_entries(supplier_id, id DESC);
