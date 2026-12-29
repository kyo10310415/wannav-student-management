import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fetchInternalCustomers, fetchInternalTutors } from '../services/internalRoster.js';
import { readStudentHolds, readTrainingTutors } from '../services/rosterHolds.js';
import {checkStagedRoster,readCutover,remainingHolds} from '../services/rosterCutover.js';
import { calendarRoster, protectedStudents } from '../services/rosterComparison.js';

// Export only the columns the legacy GAS needs. Payment and Discord data stay out of the feed.
export function buildRosterExport(current, tutors, customers, staff, origin, holds, training) {
  const safe = protectedStudents(current, customers, origin, holds);
  if (!safe.summary.matched || !staff.length) throw Error('Incomplete roster');
  const calendar = calendarRoster(tutors, staff, training);
  const students = safe.rows.map(({ student_id, name, status, contract_plan, character_name,
    homeroom_tutor, notion_page_id, notion_url, youtube_channel_id, x_account_id }) => ({
    student_id, name, status, contract_plan, character_name, homeroom_tutor,
    notion_page_id, notion_url, youtube_channel_id, x_account_id
  }));
  return { version: 1, students, tutors: calendar.rows, held: safe.summary.retained,
    training: training.size, studentCount: students.length, tutorCount: calendar.rows.length };
}

export async function loadRosterSources(env) {
  const [studentsCsv, tutorsCsv] = await Promise.all([
    readFile(env.ROSTER_STUDENT_HOLDS_CSV, 'utf8'), readFile(env.ROSTER_TUTOR_HOLDS_CSV, 'utf8')
  ]);
  const baseline = readStudentHolds(studentsCsv);
  const decisions = await readCutover(env,baseline);
  const holds = remainingHolds(decisions,baseline);
  const training = readTrainingTutors(tutorsCsv);
  const [customers, staff] = await Promise.all([
    fetchInternalCustomers(env.ROSTER_CUSTOMER_ORIGIN, env.WANNAV_CUSTOMER_READ_TOKEN),
    fetchInternalTutors(env.ROSTER_DOCS_ORIGIN, env.WANNAV_TUTOR_READ_TOKEN)
  ]);
  return { customers, staff, holds, training, decisions, origin: env.ROSTER_CUSTOMER_ORIGIN };
}

export async function readRosterExport(db, env) {
  const { customers, staff, holds, training, decisions } = await loadRosterSources(env);
  const current = await db(`SELECT student_id,name,status,contract_plan,character_name,homeroom_tutor,
    notion_page_id,notion_url,youtube_channel_id,x_account_id,left(lesson_start_date::text,10) AS start_month
    FROM students ORDER BY student_id`);
  checkStagedRoster(current.rows,decisions);
  const tutors = await db(`SELECT employee_id,name,tutor_name,email,team,notion_name,job_type,status,
    notion_page_id FROM tutors ORDER BY employee_id`);
  return buildRosterExport(current.rows, tutors.rows, customers, staff, env.ROSTER_CUSTOMER_ORIGIN, holds, training);
}

export function installRosterExport(app, { db, env = process.env, read = readRosterExport }) {
  const endpoint = (path, handler, prefix) => app.get('/integrations/roster/v1/' + path, async c => {
    c.header('Cache-Control', 'private, no-store');
    const digest = env[prefix + '_SHA256'];
    if (!/^[a-f0-9]{64}$/.test(digest ?? '') || !(Date.parse(env[prefix + '_UNTIL']) > Date.now()))
      return c.body(null, 404);
    const token = c.req.header('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43,128})$/)?.[1];
    if (!token || !timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(digest, 'hex')))
      return c.body(null, 401);
    try {
      return c.json(await handler(db, env));
    } catch {
      return c.body(null, 503);
    }
  });
  endpoint('cache', read, 'ROSTER_EXPORT');
  endpoint('calendar', async db => {
    const { rows } = await db(activeTutors);
    const emails = rows.map(t => t.email?.trim().toLowerCase());
    if (!emails.length || emails.some(e => !e) || new Set(emails).size !== emails.length)
      throw Error('Incomplete Tutor contacts');
    return { version: 1, emails };
  }, 'ROSTER_CALENDAR');
  endpoint('assignments', async db => {
    const { rows } = await db(assignmentSql);
    if (!rows.length) throw Error('No assignments');
    return { version: 1, employees: Object.fromEntries(rows.map(r => [r.student_id,r.employee_id])) };
  }, 'ROSTER_ASSIGNMENTS');
}

const activeTutors = "SELECT employee_id, notion_name, email FROM tutors WHERE status='アクティブ' AND job_type LIKE '%Tutor%'";
export const assignmentSql = `
  SELECT s.student_id, min(t.employee_id) AS employee_id
  FROM students s JOIN (${activeTutors}) t ON t.notion_name = s.homeroom_tutor
  WHERE trim(t.notion_name) <> '' AND t.employee_id IS NOT NULL
  GROUP BY s.student_id HAVING count(*) = 1`;
