-- Apply only to a verification DB until the roster cutover is approved.
CREATE TABLE IF NOT EXISTS roster_student_links (
  student_id text PRIMARY KEY,
  customer_id uuid UNIQUE,
  review_reason text,
  CHECK (customer_id IS NOT NULL OR review_reason IS NOT NULL)
);

-- Keep imported labels separate from the names used by existing joins and reports.
CREATE TABLE IF NOT EXISTS roster_tutor_sources (
  employee_id text PRIMARY KEY,
  name text, tutor_name text, email text, team text, notion_name text,
  job_type text, status text
);

CREATE TABLE IF NOT EXISTS roster_extension_results (
  student_id text PRIMARY KEY,
  result text
);
