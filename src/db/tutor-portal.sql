-- Explicit, one-time cutover migration. Never run from application startup.
BEGIN;
SET LOCAL lock_timeout = '4s';
SET LOCAL statement_timeout = '90s';
SET LOCAL search_path = public;
LOCK TABLE lessons, lesson_reports, minutes IN SHARE ROW EXCLUSIVE MODE;
CREATE SCHEMA tutor_portal;
REVOKE ALL ON SCHEMA tutor_portal FROM PUBLIC;

CREATE TABLE tutor_portal_slots (
  slot_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lesson_id integer NOT NULL,
  calendar_event_id text NOT NULL,
  student_id text NOT NULL,
  lesson_date date NOT NULL,
  lesson_time text,
  tutor_name text,
  calendar_email text,
  closed_at timestamptz
);
CREATE UNIQUE INDEX portal_current_lesson ON tutor_portal_slots (lesson_id) WHERE closed_at IS NULL;
CREATE INDEX portal_daily_slots ON tutor_portal_slots (lesson_date, student_id, lesson_time);

CREATE FUNCTION tutor_portal.slot_time(d timestamp, t text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN trim(t) ~ '^([01]?[0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$'
    THEN to_char(trim(t)::time,'HH24:MI')
    WHEN d::time <> time '00:00' THEN to_char(d,'HH24:MI') END
$$;
INSERT INTO tutor_portal_slots (lesson_id, calendar_event_id, student_id, lesson_date, lesson_time, tutor_name)
SELECT id, calendar_event_id, student_id, lesson_date::date,
       tutor_portal.slot_time(lesson_date,lesson_time), tutor_name FROM lessons;

-- Track effective slots, not import attempts. Never recycle an old slot on a move back.
CREATE FUNCTION tutor_portal.capture_slot() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog,public AS $$
DECLARE new_time text;
BEGIN
  IF TG_OP <> 'DELETE' THEN
    new_time := tutor_portal.slot_time(NEW.lesson_date,NEW.lesson_time);
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.student_id = OLD.student_id AND
      NEW.lesson_date::date = OLD.lesson_date::date AND
      new_time IS NOT DISTINCT FROM tutor_portal.slot_time(OLD.lesson_date,OLD.lesson_time) THEN
    UPDATE public.tutor_portal_slots SET calendar_event_id=NEW.calendar_event_id,tutor_name=NEW.tutor_name
      WHERE lesson_id=OLD.id AND closed_at IS NULL AND
      (calendar_event_id,tutor_name) IS DISTINCT FROM (NEW.calendar_event_id,NEW.tutor_name);
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    UPDATE public.tutor_portal_slots SET closed_at=now() WHERE lesson_id=OLD.id AND closed_at IS NULL;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO public.tutor_portal_slots (lesson_id,calendar_event_id,student_id,lesson_date,lesson_time,tutor_name)
      VALUES (NEW.id,NEW.calendar_event_id,NEW.student_id,NEW.lesson_date::date,new_time,NEW.tutor_name);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER portal_track_slot AFTER INSERT OR UPDATE OR DELETE ON lessons
  FOR EACH ROW EXECUTE FUNCTION tutor_portal.capture_slot();

-- Keep the original row IDs and downstream foreign keys, including funnel follow-ups.
ALTER TABLE lesson_reports ADD COLUMN portal_reservation_id uuid REFERENCES tutor_portal_slots(slot_id);
CREATE UNIQUE INDEX portal_legacy_day ON lesson_reports(student_id,lesson_date) WHERE portal_reservation_id IS NULL;
CREATE UNIQUE INDEX portal_one_report ON lesson_reports(portal_reservation_id);
DO $$
DECLARE day_key name;
BEGIN
  SELECT conname INTO STRICT day_key FROM pg_constraint
    WHERE conrelid='public.lesson_reports'::regclass AND contype='u'
      AND pg_get_constraintdef(oid)='UNIQUE (student_id, lesson_date)';
  EXECUTE format('ALTER TABLE public.lesson_reports DROP CONSTRAINT %I',day_key);
END $$;
CREATE INDEX portal_report_day ON lesson_reports(student_id,lesson_date);

-- Review-only sessions have a receipt but no counted lesson report.
CREATE TABLE tutor_portal.receipts (
  report_id uuid PRIMARY KEY,
  reservation_id uuid UNIQUE NOT NULL REFERENCES tutor_portal_slots(slot_id),
  lesson_report_id integer UNIQUE REFERENCES lesson_reports(id),
  tutor_id text NOT NULL,
  submitted jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE tutor_portal.corrections (
  request_id uuid PRIMARY KEY,
  lesson_report_id integer NOT NULL REFERENCES lesson_reports(id),
  requested_by text NOT NULL,
  reason text NOT NULL,
  changes jsonb NOT NULL,
  before_value jsonb NOT NULL,
  after_value jsonb,
  requested_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_by text, decided_at timestamptz, decision_reason text
);
CREATE UNIQUE INDEX portal_one_open_request ON tutor_portal.corrections(lesson_report_id) WHERE status='pending';
CREATE INDEX portal_decisions ON tutor_portal.corrections(lesson_report_id,requested_at DESC);

ALTER TABLE minutes ADD COLUMN portal_reservation_id uuid REFERENCES tutor_portal_slots(slot_id);
CREATE UNIQUE INDEX portal_legacy_minutes ON minutes(student_id,lesson_date) WHERE portal_reservation_id IS NULL;
CREATE UNIQUE INDEX portal_slot_minutes ON minutes(portal_reservation_id);
CREATE UNIQUE INDEX portal_transcript ON minutes(drive_file_id)
  WHERE portal_reservation_id IS NOT NULL AND drive_file_id IS NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indrelid='public.minutes'::regclass
      AND indexrelid='public.idx_minutes_student_date'::regclass AND indisunique
      AND pg_get_indexdef(indexrelid) LIKE '% USING btree (student_id, lesson_date)') THEN
    RAISE EXCEPTION 'Unexpected minutes day index';
  END IF;
END $$;
DROP INDEX idx_minutes_student_date;
ALTER INDEX portal_legacy_minutes RENAME TO idx_minutes_student_date;

-- Do not expose bearer material, evidence, or the full receipt on a portal read connection.
-- Use the active roster's exclusion rules when installed.
DO $$
BEGIN
  IF to_regclass('wannav_active.students') IS NOT NULL THEN
    CREATE VIEW tutor_portal.active_students AS SELECT student_id FROM wannav_active.students;
  ELSE
    CREATE VIEW tutor_portal.active_students AS SELECT student_id FROM public.students;
  END IF;
END $$;
-- Neither legacy tutor_name nor a current homeroom assignment proves calendar ownership.
-- Both imports have checked the source calendar against the effective handover before this call.
CREATE FUNCTION tutor_portal.sync_lesson(
  event text, student text, tutor text, day_time timestamp, summary text,
  details text, meeting text, slot_time text, calendar text
) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog,wannav_active,public AS $$
DECLARE saved integer;
BEGIN
  INSERT INTO lessons (calendar_event_id,student_id,tutor_name,lesson_date,title,description,meet_link,lesson_time,updated_at)
  VALUES (event,student,tutor,day_time,summary,details,meeting,slot_time,now())
  ON CONFLICT (calendar_event_id) DO UPDATE SET
    student_id=excluded.student_id,tutor_name=excluded.tutor_name,lesson_date=excluded.lesson_date,
    title=excluded.title,description=excluded.description,meet_link=excluded.meet_link,
    lesson_time=excluded.lesson_time,updated_at=now()
  RETURNING id INTO STRICT saved;
  UPDATE public.tutor_portal_slots SET calendar_email=nullif(lower(trim(calendar)),'')
    WHERE lesson_id=saved AND closed_at IS NULL AND calendar_email IS DISTINCT FROM nullif(lower(trim(calendar)),'');
END $$;
REVOKE ALL ON FUNCTION tutor_portal.sync_lesson(text,text,text,timestamp,text,text,text,text,text) FROM PUBLIC;

-- Resolve only one active account. An ambiguous helper never falls through to the homeroom tutor.
CREATE VIEW tutor_portal.slot_owners AS
SELECT s.slot_id,s.lesson_id,s.calendar_event_id,s.student_id,s.lesson_date,s.lesson_time,s.tutor_name,s.closed_at,
       account.employee_id,account.email,account.tutor_name AS owner_name, h.accepted_at
FROM tutor_portal_slots s JOIN tutor_portal.active_students a USING(student_id)
LEFT JOIN LATERAL (
  SELECT COUNT(*) AS n,min(accepted_by_tutor_id) AS employee_id,min(accepted_at)::timestamptz AS accepted_at
  FROM helper_requests WHERE student_id=s.student_id AND lesson_date=s.lesson_date
    AND status='accepted' AND tutor_portal.slot_time(NULL,lesson_time::text)=s.lesson_time
) h ON true
LEFT JOIN LATERAL (
  SELECT min(t.employee_id) AS employee_id,min(t.email) AS email,min(t.tutor_name) AS tutor_name
  FROM booking_tutor_accounts t
  WHERE CASE WHEN h.n=1 THEN t.employee_id=h.employee_id AND h.accepted_at<=now()
            AND NOT EXISTS (SELECT 1 FROM tutor_portal_slots other
              WHERE other.student_id=s.student_id AND other.lesson_date=s.lesson_date
                AND other.lesson_time=s.lesson_time AND other.slot_id<>s.slot_id)
          WHEN h.n=0 THEN t.email=s.calendar_email
          ELSE FALSE END
  HAVING COUNT(*)=1
) account ON true;

CREATE VIEW tutor_portal.lesson_reports AS
  SELECT r.id,r.student_id,r.lesson_date,r.lesson_result,r.lesson_number,r.pro_curriculum,
         r.pro_text_number,r.mission_submission,r.tutor_name,r.reported_at,r.report_origin,
         p.report_id,r.portal_reservation_id AS reservation_id,coalesce(p.tutor_id,s.employee_id) AS tutor_id,
         s.calendar_event_id,s.lesson_time,s.closed_at
  FROM lesson_reports r JOIN tutor_portal.active_students a USING(student_id)
  LEFT JOIN tutor_portal.receipts p ON p.lesson_report_id=r.id
  LEFT JOIN tutor_portal.slot_owners s ON s.slot_id=r.portal_reservation_id;
COMMIT;
