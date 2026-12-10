export const LESSON_REPORT_MISSION_SCHEMA = `
  ALTER TABLE lesson_reports ADD COLUMN IF NOT EXISTS mission_submission TEXT
    CONSTRAINT lesson_reports_mission_submission_check
    CHECK (mission_submission IN ('提出済み', '未提出', 'ミッションなし'));`;
