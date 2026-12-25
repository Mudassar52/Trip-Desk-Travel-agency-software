-- Existing rows stay unclassified. Package snapshots remain authoritative.
ALTER TABLE agency.bookings ADD COLUMN manual_travel_region text
  CHECK (manual_travel_region IN ('Domestic','International'));
