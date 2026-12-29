import { getBookingMonth, getBookingNotificationStudents } from './bookingNotificationService.js';
import { prepareStudents } from './internalRoster.js';

const studentFields = ['name','status','contract_plan','character_name','homeroom_tutor','youtube_channel_id','x_account_id','notion_page_id','start_month'];
const tutorFields = ['name','tutor_name','email','team','notion_name','job_type','status'];

export function calendarRoster(current, proposed, training) {
  if (!training?.size || !proposed.length) throw Error('Missing calendar roster');
  // Calendar selection uses employee ID and email only. Legacy labels stay local.
  const contacts = proposed.map(({ employee_id, email }) => ({ employee_id, email }));
  const protectedRows = holdRosterConflicts(current, contacts, 'employee_id', ['email'], training);
  const rows = protectedRows.rows.filter(t => t.status === 'アクティブ' && t.job_type?.includes('Tutor'));
  const sources = new Set(contacts.map(t => t.employee_id));
  const emails = rows.map(t => t.email?.trim().toLowerCase());
  if (rows.filter(t => training.has(t.employee_id)).length !== training.size ||
      rows.some(t => !training.has(t.employee_id) && !sources.has(t.employee_id)) ||
      emails.some(email => !email) || new Set(emails).size !== emails.length)
    throw Error('Incomplete or ambiguous calendar contacts');
  return { rows, emails };
}

export function protectedStudents(current, customers, origin, holds) {
  if (!(holds instanceof Set)) throw Error('Student hold list is required');
  const { students } = prepareStudents(customers, origin);
  return holdRosterConflicts(current, students, 'student_id', studentFields, holds);
}

function comparable(row, field) {
  const value = row[field] ?? '';
  return field === 'notion_page_id' ? value.replaceAll('-', '').toLowerCase() : value;
}

// Only matched rows with no conflicting values can acquire the new source identifier.
// The preview never removes missing rows, creates accounts, or reactivates an existing record.
export function holdRosterConflicts(current, proposed, key, fields, holds = new Set()) {
  const next = new Map(proposed.map(row => [row[key], row]));
  if (next.size !== proposed.length || new Set(current.map(row => row[key])).size !== current.length)
    throw Error('Duplicate key');
  const summary = { matched: 0, conflicts: 0, currentOnly: 0, sourceOnly: 0, blockedReactivations: 0 };
  let retained = 0;
  const rows = current.map(previous => {
    const pinned = holds.has(previous[key]);
    if (pinned) retained++;
    const candidate = next.get(previous[key]);
    if (!candidate) { summary.currentOnly++; return previous; }
    next.delete(previous[key]);
    if (fields.some(field => comparable(previous, field) !== comparable(candidate, field))) {
      summary.conflicts++;
      if (previous.status !== 'アクティブ' && candidate.status === 'アクティブ') summary.blockedReactivations++;
      return previous;
    }
    summary.matched++;
    if (pinned) return previous;
    return { ...previous, ...candidate };
  });
  if (retained !== holds.size) throw Error('Held student absent from current roster');
  if (holds.size) summary.retained = retained;
  summary.sourceOnly = next.size;
  return { rows, summary };
}

function compare(before, after, key, fields) {
  const index = rows => new Map(rows.map(row => [row[key], row]));
  const old = index(before), next = index(after);
  if (old.size !== before.length || next.size !== after.length) throw Error('Duplicate key');
  const differences = Object.fromEntries(fields.map(field => [field, 0]));
  let added = 0, changed = 0;
  for (const [id, row] of next) {
    const previous = old.get(id);
    if (!previous) { added++; continue; }
    let different = false;
    for (const field of fields) {
      if (comparable(row, field) !== comparable(previous, field)) {
        differences[field]++;
        different = true;
      }
    }
    if (different) changed++;
  }
  return { before: old.size, after: next.size, added, missing: old.size - next.size + added, changed, differences };
}

// Infer a one-to-one crosswalk only from unchanged assignments. Never apply it to a different student.
export function previewTutorLinks(students, currentTutors, tutors) {
  const unique = (rows, key) => {
    const index = new Map();
    for (const row of rows) {
      const value = key(row);
      if (value?.trim()) index.set(value, index.has(value) ? null : row);
    }
    return index;
  };
  const email = t => t.email?.toLowerCase();
  const aliases = unique(currentTutors, t => t.notion_name);
  const oldEmails = unique(currentTutors, email);
  const newEmails = unique(tutors, email);
  const employees = unique(tutors, t => t.employee_id);
  const people = new Map(), staff = new Map();
  const record = (index, key, value) => {
    index.set(key, index.has(key) && index.get(key) !== value ? null : value);
  };
  for (const s of students) {
    if (!s.tutor_person_id) continue;
    const previous = aliases.get(s.homeroom_tutor);
    const id = previous?.employee_id;
    record(people, s.tutor_person_id, id || null);
    if (id) record(staff, id, s.tutor_person_id);
  }
  const links = new Map();
  for (const [person, id] of people) {
    if (!id || staff.get(id) !== person) continue;
    const next = employees.get(id);
    if (!next || next.status !== 'アクティブ' || newEmails.get(email(next)) !== next) continue;
    const old = oldEmails.get(email(next));
    if (old?.employee_id === id && old.status === 'アクティブ') links.set(person, id);
  }
  const assignments = new Map();
  for (const s of students) {
    const id = links.get(s.tutor_person_id);
    if (id) assignments.set(s.student_id, id);
  }
  return { assignments, summary: {
    linkedTutors: links.size, linkedStudents: assignments.size,
    activeLinked: students.filter(s => s.status === 'アクティブ' && assignments.has(s.student_id)).length,
    fallback: students.length - assignments.size,
    ambiguousPeople: [...people].filter(([person, id]) => !id || staff.get(id) !== person).length
  } };
}

// Shadow only the two roster tables inside the existing booking query. No writes or delivery code.
function candidateQuery(db, students, tutors, assignments = new Map()) {
  // Separate key spaces prevent an employee ID from matching a legacy display name.
  const legacy = name => assignments.size && name != null ? 'name:' + name : name;
  const labels = new Map(students.map(s => [s.student_id, s.homeroom_tutor]));
  const payload = JSON.stringify(students.map(({ student_id, name, contract_plan, status, homeroom_tutor }) =>
    ({ student_id, name, contract_plan, status, homeroom_tutor: assignments.has(student_id)
      ? 'id:' + assignments.get(student_id) : legacy(homeroom_tutor) })));
  const used = new Set(assignments.values());
  const contacts = JSON.stringify(tutors.flatMap(({ notion_name, email, employee_id }) => [
    { notion_name: legacy(notion_name), email },
    ...(used.has(employee_id) ? [{ notion_name: 'id:' + employee_id, email }] : [])
  ]));
  return async (sql, params) => {
    const result = await db.query(`WITH students AS (
    SELECT * FROM jsonb_to_recordset($4::jsonb) AS s(student_id text, name text, contract_plan text, status text, homeroom_tutor text)
  ), tutors AS (
    SELECT * FROM jsonb_to_recordset($5::jsonb) AS t(notion_name text, email text)
  ) SELECT * FROM (${sql}) AS recipients`, [...params, payload, contacts]);
    if (!assignments.size) return result;
    return { rows: result.rows.map(r => ({ ...r, homeroom_tutor: labels.get(r.student_id) })) };
  };
}

export async function compareRosters(db, customerDb, tutors, origin, now, studentHolds) {
  if (!(studentHolds instanceof Set)) throw Error('Student hold list is required');
  const rows = Array.isArray(customerDb) ? customerDb : (await customerDb.query('SELECT customer_id, notion_page_id, student_id, name, status, contract_plan, character_name, tutors, youtube_channel_id, x_account_id, start_month FROM wannav_roster')).rows;
  const { students, stats } = prepareStudents(rows, origin);
  if (!students.length || !tutors.length) throw Error('Empty source');
  const current = (await db.query(`SELECT student_id, name, status, contract_plan, character_name,
    homeroom_tutor, youtube_channel_id, x_account_id, notion_page_id,
    left(lesson_start_date::text, 10) AS start_month FROM students`)).rows;
  const currentTutors = (await db.query(`SELECT employee_id, name, tutor_name, email, team, notion_name, job_type, status FROM tutors`)).rows;
  const studentDiff = compare(current, students, 'student_id', studentFields);
  const tutorDiff = compare(currentTutors.filter(t => t.status === 'アクティブ'), tutors, 'employee_id', tutorFields);
  const safeStudents = holdRosterConflicts(current, students, 'student_id', studentFields, studentHolds);
  const safeTutors = holdRosterConflicts(currentTutors, tutors, 'employee_id', tutorFields);
  const contacts = new Map();
  for (const t of tutors) {
    if (t.notion_name && t.email) contacts.set(t.notion_name, (contacts.get(t.notion_name) || 0) + 1);
  }
  const active = students.filter(s => s.status === 'アクティブ');
  const jst = new Date(now.getTime() + 9 * 3600000);
  const month = offset => getBookingMonth(jst.getUTCFullYear(), jst.getUTCMonth() + 1, offset);
  const booking = {};
  const preview = candidateQuery(db, students, tutors);
  const guarded = candidateQuery(db, safeStudents.rows, safeTutors.rows);
  const links = previewTutorLinks(safeStudents.rows, currentTutors, tutors);
  const byId = candidateQuery(db, safeStudents.rows, safeTutors.rows, links.assignments);
  const recipientFields = ['booking_user_id','contract_plan','homeroom_tutor',
    'funnel_regular_booking_url','funnel_pro_booking_url','reservation_count'];
  for (const [kind, period, excludeHandovers] of [
    ['nextLink', null, true], ['nextReminder', month(1), true], ['currentReminder', month(0), false]
  ]) {
    const options = { excludeHandovers, targetMonth: period ?? month(1) };
    const old = await getBookingNotificationStudents(db.query.bind(db), period, options);
    const next = await getBookingNotificationStudents(preview, period, options);
    const protectedRows = await getBookingNotificationStudents(guarded, period, options);
    const linked = links.assignments.size
      ? await getBookingNotificationStudents(byId, period, options) : protectedRows;
    booking[kind] = {
      ...compare(old, next, 'student_id', recipientFields),
      withHolds: compare(old, protectedRows, 'student_id', recipientFields),
      byEmployeeId: { ...compare(old, linked, 'student_id', recipientFields),
        linked: linked.filter(s => links.assignments.has(s.student_id)).length },
      unassigned: next.filter(s => !s.booking_user_id).length
    };
  }
  return {
    source: stats, tutorLinks: links.summary, currentActive: current.filter(s => s.status === 'アクティブ').length,
    active: active.length, activeUnmatched: active.filter(s => contacts.get(s.homeroom_tutor) !== 1).length,
    missingNames: students.filter(s => !s.name?.trim()).length,
    missingTutorContacts: tutors.filter(t => !t.email || !t.notion_name).length,
    holds: { students: safeStudents.summary, tutors: safeTutors.summary },
    students: studentDiff, tutors: tutorDiff, booking
  };
}
