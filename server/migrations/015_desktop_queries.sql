CREATE FUNCTION agency.printf(fmt text, v numeric) RETURNS text LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE WHEN fmt='%.2f' THEN round(v,2)::text WHEN fmt='%05d' THEN lpad(v::text,greatest(5,length(v::text)),'0') ELSE v::text END
$$;
CREATE FUNCTION agency.count_true(n bigint,v boolean) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$SELECT n+CASE WHEN v THEN 1 ELSE 0 END$$;
CREATE AGGREGATE agency.sum(boolean) (SFUNC=agency.count_true,STYPE=bigint,INITCOND='0');
CREATE TABLE agency.alert_reads (alert integer REFERENCES agency.notifications(id) ON DELETE CASCADE, user_id integer REFERENCES agency.users(id), PRIMARY KEY(alert,user_id));
CREATE TABLE agency.revisions(id boolean PRIMARY KEY DEFAULT TRUE CHECK(id), version bigint NOT NULL DEFAULT 0);
INSERT INTO agency.revisions DEFAULT VALUES;
CREATE FUNCTION agency.revise() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN UPDATE agency.revisions SET version=version+1;RETURN NULL;END $$;
DO $$
DECLARE t record;
BEGIN
 FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='agency' AND tablename NOT IN ('revisions','roles','users','audit_logs','alert_reads','notifications') LOOP
 EXECUTE format('CREATE TRIGGER revision AFTER INSERT OR UPDATE OR DELETE ON agency.%I FOR EACH STATEMENT EXECUTE FUNCTION agency.revise()',t.tablename);
 END LOOP;
END $$;
