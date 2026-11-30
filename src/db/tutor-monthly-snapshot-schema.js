export const TUTOR_MONTHLY_SNAPSHOT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS tutor_monthly_snapshots (
    year_month VARCHAR(7) PRIMARY KEY,
    captured_at TIMESTAMPTZ NOT NULL,
    payload JSONB NOT NULL
  )`;
