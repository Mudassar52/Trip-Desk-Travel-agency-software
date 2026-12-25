ALTER TABLE agency.bookings ADD COLUMN entry_verified boolean NOT NULL DEFAULT false,
 ADD COLUMN request_key text, ADD COLUMN request_body text;
CREATE UNIQUE INDEX booking_requests ON agency.bookings(request_key) WHERE request_key IS NOT NULL;
CREATE TABLE agency.travel_allocations (
 tour_id integer NOT NULL REFERENCES agency.tours(id) ON DELETE CASCADE,
 booking_id integer NOT NULL REFERENCES agency.bookings(id) ON DELETE CASCADE,
 passenger integer NOT NULL CHECK(passenger>0),vehicle text, seat text, room text,
 capacity integer CHECK(capacity BETWEEN 1 AND 12), flight text, guide text,
 PRIMARY KEY(booking_id,passenger), UNIQUE(tour_id,vehicle,seat)
);
CREATE TABLE agency.shared_operations (
 group_type text NOT NULL, group_id integer NOT NULL, service_key text NOT NULL,
 booking_id integer NOT NULL REFERENCES agency.bookings(id), component_id integer NOT NULL,
 signature text NOT NULL, PRIMARY KEY(group_type,group_id,service_key)
);
ALTER TABLE agency.tours ADD COLUMN region text, ADD COLUMN travel_style text, ADD COLUMN journey text,
 ADD COLUMN depart_from text, ADD COLUMN route_cities text, ADD COLUMN leader_name text,
 ADD COLUMN departure_mode text, ADD COLUMN travel_stage text;
ALTER TABLE agency.tour_components ADD COLUMN fixed_cost boolean NOT NULL DEFAULT false;
ALTER TABLE agency.travellers ADD COLUMN local_id text, ADD COLUMN age_band text, ADD COLUMN emergency_phone text, ADD COLUMN traveller_phone text;
CREATE UNIQUE INDEX companion_local_id ON agency.travellers (customer_id,local_id) WHERE local_id IS NOT NULL;
ALTER TABLE agency.customers ADD COLUMN travel_band text;
CREATE TABLE agency.travel_amendments (
 request_key uuid PRIMARY KEY, booking_id integer NOT NULL REFERENCES agency.bookings(id),
 actor text NOT NULL, reason text NOT NULL, details jsonb NOT NULL, changed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE agency.shared_operations ADD COLUMN operation_id integer;
CREATE TABLE agency.travel_lines (
 booking_id integer NOT NULL REFERENCES agency.bookings(id) ON DELETE CASCADE,
 position integer NOT NULL, operation_id integer NOT NULL, PRIMARY KEY(booking_id,position)
);
