ALTER TABLE public.attendance_corrections
 ADD COLUMN cancelled boolean NOT NULL DEFAULT false,
 ADD COLUMN superseded boolean NOT NULL DEFAULT false,
 ADD COLUMN prior jsonb,
 ADD COLUMN direct boolean NOT NULL DEFAULT false;
CREATE INDEX correction_day ON public.attendance_corrections(user_id,day,created_at DESC);
