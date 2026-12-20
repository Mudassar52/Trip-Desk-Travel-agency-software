-- Activity events are retained separately. Manual attendance starts on rollout day.
CREATE TABLE public.register_start (
 id integer PRIMARY KEY CHECK(id=1), day date NOT NULL
);
INSERT INTO public.register_start VALUES(1,((now() AT TIME ZONE 'UTC') +
  coalesce((SELECT (data->>'utcOffsetMinutes')::int FROM public.attendance_settings WHERE id=1),300)*interval '1 minute')::date);
CREATE TABLE public.staff_marks (
 user_id uuid NOT NULL, day date NOT NULL, time_in timestamptz NOT NULL, time_out timestamptz,
 shift jsonb NOT NULL, PRIMARY KEY(user_id,day), CHECK(time_out IS NULL OR time_out>=time_in)
);
CREATE TABLE public.staff_shifts (
 user_id uuid NOT NULL, effective date NOT NULL, shift jsonb NOT NULL, changed_by uuid NOT NULL,
 PRIMARY KEY(user_id,effective)
);
CREATE TABLE public.office_holidays(day date PRIMARY KEY,title text NOT NULL,changed_by uuid NOT NULL);
CREATE TABLE public.staff_leave (
 id bigserial PRIMARY KEY,user_id uuid NOT NULL, first_day date NOT NULL,last_day date NOT NULL,
 kind text NOT NULL CHECK(kind IN ('Paid','Unpaid')),reason text NOT NULL,
 status text NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Approved','Rejected','Withdrawn')),
 created_at timestamptz NOT NULL DEFAULT now(),decided_by uuid,decided_at timestamptz,
 CHECK(last_day>=first_day AND last_day-first_day<=61)
);
CREATE INDEX staff_leave_range ON public.staff_leave(user_id,first_day,last_day);
CREATE TABLE public.register_log (
 id bigserial PRIMARY KEY,actor uuid NOT NULL,action text NOT NULL,details jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
