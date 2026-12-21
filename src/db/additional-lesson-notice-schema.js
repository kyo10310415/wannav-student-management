export const ADDITIONAL_LESSON_NOTICE_SCHEMA = `
  ALTER TABLE users ADD COLUMN IF NOT EXISTS additional_lesson_url TEXT;
  ALTER TABLE tutor_booking_url_history ADD COLUMN IF NOT EXISTS new_additional_url TEXT;

  CREATE TABLE IF NOT EXISTS additional_lesson_notice_start (
    singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
  );
  INSERT INTO additional_lesson_notice_start (singleton) VALUES (TRUE) ON CONFLICT DO NOTHING;

  -- Only new requests can opt in. Existing status rows keep FALSE permanently.
  ALTER TABLE additional_lesson_status
    ADD COLUMN IF NOT EXISTS notice_eligible BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS notice_claimed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS notice_sent_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS notice_message_id TEXT;

  CREATE OR REPLACE FUNCTION log_tutor_booking_url_change()
  RETURNS TRIGGER AS $$
  BEGIN
    IF OLD.funnel_regular_booking_url IS DISTINCT FROM NEW.funnel_regular_booking_url
       OR OLD.funnel_pro_booking_url IS DISTINCT FROM NEW.funnel_pro_booking_url
       OR OLD.additional_lesson_url IS DISTINCT FROM NEW.additional_lesson_url THEN
      INSERT INTO tutor_booking_url_history
        (user_id, user_email, previous_regular_url, previous_pro_url,
         new_regular_url, new_pro_url, new_additional_url, changed_by, change_source)
      VALUES
        (NEW.id, NEW.email, OLD.funnel_regular_booking_url, OLD.funnel_pro_booking_url,
         NEW.funnel_regular_booking_url, NEW.funnel_pro_booking_url, NEW.additional_lesson_url,
         COALESCE(NULLIF(current_setting('app.booking_url_changed_by', TRUE), ''), 'database'),
         COALESCE(NULLIF(current_setting('app.booking_url_change_source', TRUE), ''), 'database'));
    END IF;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  DROP TRIGGER IF EXISTS trg_log_tutor_booking_url_change ON users;
  CREATE TRIGGER trg_log_tutor_booking_url_change
    AFTER UPDATE OF funnel_regular_booking_url, funnel_pro_booking_url, additional_lesson_url ON users
    FOR EACH ROW EXECUTE FUNCTION log_tutor_booking_url_change();
`;
