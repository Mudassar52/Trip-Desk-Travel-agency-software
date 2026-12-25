-- No repricing, balance updates or retroactive splitting.
ALTER TABLE agency.packages ADD sale_basis text NOT NULL DEFAULT 'Total' CHECK(sale_basis IN ('Total','Person')),
 ADD cost_basis text NOT NULL DEFAULT 'Total' CHECK(cost_basis IN ('Total','Person')),
 ADD fares jsonb NOT NULL DEFAULT '{}';
ALTER TABLE agency.bookings ADD lap_infants integer NOT NULL DEFAULT 0 CHECK(lap_infants>=0),
 ADD party_ref text, ADD passenger_kind text, ADD sharing text;
CREATE TABLE agency.package_versions(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, package_id integer NOT NULL,
 saved_at timestamptz DEFAULT now(), actor text, snapshot jsonb NOT NULL);
CREATE INDEX ON agency.package_versions(package_id,id);
CREATE TABLE agency.departure_events(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 group_type text NOT NULL, group_id integer NOT NULL, action text NOT NULL, booking_id integer,
 actor text NOT NULL, details jsonb NOT NULL, logged_at timestamptz DEFAULT now());
CREATE INDEX ON agency.departure_events(group_type,group_id,id);
CREATE TABLE agency.departure_queue(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 group_type text NOT NULL, group_id integer NOT NULL, customer_id integer NOT NULL REFERENCES agency.customers(id),
 package_id integer NOT NULL REFERENCES agency.packages(id), added_at timestamptz DEFAULT now(),
 UNIQUE(group_type,group_id,customer_id));
CREATE TABLE agency.hajj_stops(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, group_id integer NOT NULL REFERENCES agency.hajj_groups(id) ON DELETE CASCADE,
 site text NOT NULL CHECK(site IN ('Mina','Arafat','Muzdalifah')), camp text NOT NULL, bus text, depart text,
 supervisor text, status text NOT NULL, notes text, UNIQUE(group_id,site,camp));
