CREATE FUNCTION agency.stamp(v text, VARIADIC mods text[]) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE d timestamp; m text;
BEGIN
 IF v IS NULL OR v='' THEN RETURN NULL; END IF;
 d:=CASE WHEN v='now' THEN now() AT TIME ZONE 'UTC' ELSE v::timestamp END;
 FOREACH m IN ARRAY mods LOOP
   IF m='start of month' THEN d:=date_trunc('month',d);
   ELSIF m='start of year' THEN d:=date_trunc('year',d);
   ELSIF m NOT IN ('localtime','utc') THEN d:=d+m::interval; END IF;
 END LOOP;
 RETURN to_char(d,'YYYY-MM-DD HH24:MI:SS');
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN NULL;
END $$;
CREATE FUNCTION agency.stamp(v text) RETURNS text LANGUAGE sql STABLE AS $$SELECT agency.stamp(v,VARIADIC ARRAY[]::text[])$$;
CREATE FUNCTION agency.day(v text) RETURNS text LANGUAGE sql STABLE AS $$SELECT left(agency.stamp(v),10)$$;
CREATE FUNCTION agency.day(v text,VARIADIC mods text[]) RETURNS text LANGUAGE sql STABLE AS $$SELECT left(agency.stamp(v,VARIADIC mods),10)$$;
CREATE FUNCTION agency.julianday(v text) RETURNS numeric LANGUAGE sql STABLE AS $$SELECT extract(epoch from agency.stamp(v)::timestamp)/86400+2440587.5$$;
CREATE FUNCTION agency.strftime(fmt text,v text) RETURNS text LANGUAGE sql STABLE AS $$SELECT to_char(agency.stamp(v)::timestamp,replace(replace(replace(replace(replace(replace(fmt,'%Y','YYYY'),'%m','MM'),'%d','DD'),'%H','HH24'),'%M','MI'),'%S','SS'))$$;
