import { readFile } from 'node:fs/promises';
import { fetchInternalCustomers, fetchInternalReview } from './internalRoster.js';
import { protectedStudents } from './rosterComparison.js';
import { readStudentHolds } from './rosterHolds.js';
import {readCutover,remainingHolds} from './rosterCutover.js';

// The existing page identifier is a local lookup key, never a destination for HTTP requests.
export function createMigrationReviewReader({ students, origin, token, holds, request = fetch }) {
  const pages = new Map();
  const key = id => id?.replaceAll('-', '').toLowerCase();
  for (const student of students) {
    const id = key(student.notion_page_id);
    if (id) pages.set(id, pages.has(id) ? null : student);
  }
  return async (pageId, mapping) => {
    const student = pages.get(key(pageId));
    if (!student?.customer_id) throw Error('Review requires a verified student');
    return fetchInternalReview(origin, token, student, holds, mapping, request);
  };
}

export async function readMigratedReview(db, pageId, mapping, env = process.env) {
  const baseline = readStudentHolds(await readFile(env.ROSTER_STUDENT_HOLDS_CSV, 'utf8'));
  const holds = remainingHolds(await readCutover(env,baseline),baseline);
  const origin = env.ROSTER_CUSTOMER_ORIGIN;
  if (env.ROSTER_DIRECT_SYNC === 'true') {
    const { rows: students } = await db(`SELECT s.student_id, s.name, COALESCE(s.notion_page_id,l.customer_id::text) AS notion_page_id, l.customer_id
      FROM students s LEFT JOIN roster_student_links l
      ON l.student_id=s.student_id AND l.review_reason IS NULL`);
    return createMigrationReviewReader({students,origin,token:env.WANNAV_REVIEW_READ_TOKEN,holds})(pageId,mapping);
  }
  const customers = await fetchInternalCustomers(origin, env.WANNAV_CUSTOMER_READ_TOKEN);
  const { rows: current } = await db(`SELECT student_id, name, status, contract_plan, character_name,
    homeroom_tutor, youtube_channel_id, x_account_id, notion_page_id,
    left(lesson_start_date::text, 10) AS start_month FROM students`);
  const { rows: students } = protectedStudents(current, customers, origin, holds);
  const read = createMigrationReviewReader({ students, origin, token: env.WANNAV_REVIEW_READ_TOKEN, holds });
  return read(pageId, mapping);
}
