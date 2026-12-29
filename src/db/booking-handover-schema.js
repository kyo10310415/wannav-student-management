// Keep the effective month independent of the handover screen's monthly reset.
export const BOOKING_HANDOVER_SCHEMA = `
  ALTER TABLE handover_assignments ADD COLUMN booking_month date;
  CREATE TABLE booking_handover_months (
    student_id varchar(50) NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
    effective_month date NOT NULL CHECK (EXTRACT(day FROM effective_month) = 1),
    tutor_name text NOT NULL,
    employee_id text,
    PRIMARY KEY(student_id, effective_month)
  );

  CREATE VIEW booking_tutor_accounts AS
    WITH candidates AS (
      SELECT t.*, COUNT(*) OVER (PARTITION BY trim(t.tutor_name)) AS same_name,
             COUNT(*) OVER (PARTITION BY lower(trim(t.email))) AS same_email
      FROM tutors t
    )
    SELECT t.employee_id, trim(t.tutor_name) AS tutor_name, t.notion_name,
           lower(trim(t.email)) AS email, account.user_id
    FROM candidates t
    CROSS JOIN LATERAL (
      SELECT min(u.id) AS user_id FROM users u
      WHERE lower(trim(u.email)) = lower(trim(t.email))
      HAVING count(*) = 1 AND bool_and(coalesce(u.job_title,'') <> '契約解除')
    ) account
    WHERE t.same_name = 1 AND t.same_email = 1 AND trim(t.email) <> ''
      AND t.status = 'アクティブ' AND t.job_type LIKE '%Tutor%';

  CREATE VIEW booking_handover_routes AS
    SELECT h.student_id, h.effective_month, h.tutor_name, t.email, t.user_id, t.notion_name
    FROM booking_handover_months h
    LEFT JOIN booking_tutor_accounts t ON t.employee_id = h.employee_id;

  UPDATE handover_assignments
  SET booking_month = (date_trunc('month', assigned_at AT TIME ZONE 'Asia/Tokyo') + interval '1 month')::date
  WHERE nullif(trim(handover_tutor_name),'') IS NOT NULL;

  INSERT INTO booking_handover_months
  SELECT h.student_id, h.booking_month, trim(h.handover_tutor_name), t.employee_id
  FROM handover_assignments h
  LEFT JOIN booking_tutor_accounts t ON t.tutor_name = trim(h.handover_tutor_name)
  WHERE h.booking_month IS NOT NULL;

  CREATE FUNCTION record_booking_handover() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF nullif(trim(NEW.handover_tutor_name),'') IS NULL THEN
      IF TG_OP = 'UPDATE' AND NEW.reset_at IS NOT DISTINCT FROM OLD.reset_at THEN
        DELETE FROM booking_handover_months
        WHERE student_id = OLD.student_id AND effective_month = OLD.booking_month;
      END IF;
      NEW.booking_month := NULL;
      RETURN NEW;
    END IF;
    NEW.booking_month := coalesce(NEW.booking_month,
      (date_trunc('month', NEW.assigned_at AT TIME ZONE 'Asia/Tokyo') + interval '1 month')::date);
    INSERT INTO booking_handover_months (student_id,effective_month,tutor_name,employee_id)
    VALUES (NEW.student_id, NEW.booking_month, trim(NEW.handover_tutor_name),
      (SELECT employee_id FROM booking_tutor_accounts WHERE tutor_name = trim(NEW.handover_tutor_name)))
    ON CONFLICT (student_id,effective_month) DO UPDATE
      SET tutor_name=excluded.tutor_name, employee_id=excluded.employee_id;
    RETURN NEW;
  END $$;
  CREATE TRIGGER save_booking_handover
    BEFORE INSERT OR UPDATE OF handover_tutor_name ON handover_assignments
    FOR EACH ROW EXECUTE FUNCTION record_booking_handover();
`;

export const DROP_BOOKING_HANDOVER_SCHEMA = `
  DROP TRIGGER save_booking_handover ON handover_assignments;
  DROP FUNCTION record_booking_handover();
  DROP VIEW booking_handover_routes;
  DROP VIEW booking_tutor_accounts;
  DROP TABLE booking_handover_months;
  ALTER TABLE handover_assignments DROP COLUMN booking_month;
`;
