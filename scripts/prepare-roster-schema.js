// Generates a reviewable artifact only. No database connection, migration or destructive rollback.
import {readFileSync,writeFileSync} from 'node:fs';
import {BOOKING_HANDOVER_SCHEMA} from '../src/db/booking-handover-schema.js';

const target=process.argv[2];
if (!target) throw Error('Provide a new output SQL file path');
const roster=readFileSync(new URL('../src/db/direct-roster.sql',import.meta.url),'utf8');
const sql=`BEGIN;
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='60s';
SET LOCAL search_path=public,pg_catalog;
LOCK TABLE migration_history IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
  IF (SELECT max(version) FROM migration_history) IS DISTINCT FROM 69
    OR to_regclass('roster_student_links') IS NOT NULL
    OR to_regclass('roster_tutor_sources') IS NOT NULL
    OR to_regclass('roster_extension_results') IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected migration state';
  END IF;
END $$;
${BOOKING_HANDOVER_SCHEMA}
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM booking_handover_routes WHERE user_id IS NULL)
    OR (SELECT count(*) FROM booking_handover_routes) <>
       (SELECT count(*) FROM handover_assignments WHERE nullif(trim(handover_tutor_name),'') IS NOT NULL) THEN
    RAISE EXCEPTION 'Unresolved handover';
  END IF;
END $$;
${roster}
INSERT INTO migration_history(version,name) VALUES (70,'booking_handover_months');
COMMIT;
`;
writeFileSync(target,sql,{flag:'wx',mode:0o600});
