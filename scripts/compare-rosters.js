import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { readStudentHolds, readTrainingTutors } from '../src/services/rosterHolds.js';
import { getDatabaseConfig } from '../src/db/connection-config.cjs';
import { fetchInternalTutors, fetchInternalCustomers } from '../src/services/internalRoster.js';
import { calendarRoster, compareRosters } from '../src/services/rosterComparison.js';

const env = process.env;
const clients = [];
async function reader(connection) {
  const db = new pg.Client({ ...getDatabaseConfig(connection, env, true),
    connectionTimeoutMillis: 10000, statement_timeout: 30000 });
  db.on('error', () => { process.exitCode = 1; });
  await db.connect();
  clients.push(db);
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  return db;
}

let stage = 'configuration';
try {
  stage = 'student holds';
  const holds = readStudentHolds(await readFile(env.ROSTER_STUDENT_HOLDS_CSV, 'utf8'));
  stage = 'configuration';
  const { ROSTER_WANNAV_READ_URL, ROSTER_CUSTOMER_READ_URL, ROSTER_CUSTOMER_ORIGIN,
    ROSTER_DOCS_ORIGIN, WANNAV_TUTOR_READ_TOKEN, WANNAV_CUSTOMER_READ_TOKEN } = env;
  if (![ROSTER_WANNAV_READ_URL, WANNAV_CUSTOMER_READ_TOKEN || ROSTER_CUSTOMER_READ_URL, ROSTER_CUSTOMER_ORIGIN,
    ROSTER_DOCS_ORIGIN, WANNAV_TUTOR_READ_TOKEN].every(Boolean)) throw Error();
  stage = 'tutor API';
  const tutors = await fetchInternalTutors(ROSTER_DOCS_ORIGIN, WANNAV_TUTOR_READ_TOKEN);
  stage = 'customer reader';
  const customers = WANNAV_CUSTOMER_READ_TOKEN
    ? await fetchInternalCustomers(ROSTER_CUSTOMER_ORIGIN, WANNAV_CUSTOMER_READ_TOKEN)
    : await reader(ROSTER_CUSTOMER_READ_URL);
  stage = 'WannaV reader';
  const current = await reader(ROSTER_WANNAV_READ_URL);
  stage = 'comparison';
  const report = await compareRosters(current, customers, tutors, ROSTER_CUSTOMER_ORIGIN, new Date(), holds);
  if (env.ROSTER_TUTOR_HOLDS_CSV) {
    stage = 'calendar contacts';
    const training = readTrainingTutors(await readFile(env.ROSTER_TUTOR_HOLDS_CSV, 'utf8'));
    const { rows } = await current.query('SELECT employee_id,name,tutor_name,email,team,notion_name,job_type,status FROM tutors');
    const calendar = calendarRoster(rows, tutors, training);
    report.calendar = { contacts: calendar.emails.length, retainedTraining: training.size };
  }
  console.log(JSON.stringify(report, null, 2));
} catch {
  console.error('Roster comparison stopped at ' + stage);
  process.exitCode = 1;
} finally {
  for (const db of clients) {
    await db.query('ROLLBACK').catch(() => {});
    await db.end().catch(() => {});
  }
}
