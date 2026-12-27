import { normalizeStudentTextTypeStudentId as studentKey } from './studentTextTypeService.js';
import { ageFromBirthDate } from './extensionReviewSources.js';
import { DEFAULT_REVIEW_MAPPING, PROFILE_KEYS } from './extensionReviewRules.js';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const tutorFields = ['employee_id', 'name', 'tutor_name', 'email', 'team', 'notion_name', 'job_type', 'status'];

export function customerUrl(origin, id) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || !uuid.test(id)) throw Error('Invalid customer link');
  return origin + '/students/' + id;
}

export function customerIdFromUrl(origin, value) {
  const id = new URL(value).pathname.split('/').at(-1);
  if (customerUrl(origin, id) !== value) throw Error('Unexpected customer URL');
  return id;
}

// A normalized collision is a reason to stop, never a reason to merge two records.
export function prepareStudents(rows, origin) {
  const counts = new Map();
  const stats = { total: rows.length, noPlan: 0, noId: 0, duplicateRows: 0, multipleTutors: 0, unresolved: 0 };
  const candidates = [];
  for (const row of rows) {
    if (!row.contract_plan?.trim()) { stats.noPlan++; continue; }
    const key = studentKey(row.student_id);
    if (!key) { stats.noId++; continue; }
    counts.set(key, (counts.get(key) || 0) + 1);
    candidates.push(row);
  }
  const students = [];
  for (const { tutors, customer_id, ...row } of candidates) {
    if (counts.get(studentKey(row.student_id)) !== 1) { stats.duplicateRows++; continue; }
    const people = tutors ?? [];
    if (!Array.isArray(people)) throw Error('Invalid tutor list');
    if (people.length > 1) stats.multipleTutors++;
    if (people.some(p => p?.unresolved || !p?.name?.trim())) { stats.unresolved++; continue; }
    const personId = people.length === 1 ? people[0].id : null;
    students.push({ ...row, customer_id, customer_url: customerUrl(origin, customer_id),
      tutor_person_id: typeof personId === 'string' && uuid.test(personId) ? personId.toLowerCase() : null,
      homeroom_tutor: people.map(p => p.name).join(', ') || null });
  }
  return { students, stats };
}

async function fetchRoster(origin, token, path, request) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || !/^[A-Za-z0-9_-]{43,128}$/.test(token || ''))
    throw Error('Invalid roster source settings');
  const response = await request(origin + '/internal/wannav/' + path, {
    headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) throw Error('Roster unavailable: ' + response.status);
  return response.json();
}

export async function fetchInternalCustomers(origin, token, request = fetch) {
  const data = await fetchRoster(origin, token, 'students', request);
  if (data?.version !== 1 || !Array.isArray(data.students) || !data.students.length ||
      data.count !== data.students.length) throw Error('Incomplete customer roster');
  const ids = new Set();
  for (const row of data.students) {
    if (!uuid.test(row?.customer_id) || ids.has(row.customer_id) ||
        (row.tutors != null && !Array.isArray(row.tutors))) throw Error('Invalid customer record');
    ids.add(row.customer_id);
  }
  return data.students;
}

export async function fetchInternalTutors(origin, token, request = fetch) {
  const data = await fetchRoster(origin, token, 'tutors', request);
  if (data?.version !== 1 || !Array.isArray(data.tutors) || !data.tutors.length || data.count !== data.tutors.length)
    throw Error('Incomplete tutor roster');
  const ids = new Set();
  return data.tutors.map(row => {
    if (!row || tutorFields.some(k => typeof row[k] !== 'string') ||
        row.status !== 'アクティブ' || !row.job_type.includes('Tutor') ||
        !row.name.trim() || !row.employee_id.trim() || ids.has(row.employee_id.trim()))
      throw Error('Invalid or duplicate tutor');
    ids.add(row.employee_id.trim());
    return Object.fromEntries(tutorFields.map(key => [key, row[key].trim() || null]));
  });
}

function validateReviewMapping(id, mapping) {
  if (!uuid.test(id) || PROFILE_KEYS.some(k => mapping[k]?.source !== 'property' ||
      mapping[k].name !== DEFAULT_REVIEW_MAPPING[k].name || mapping[k].transform !== DEFAULT_REVIEW_MAPPING[k].transform))
    throw Error('Unsupported customer review mapping');
}

// Only matched rows in the protected preview have a customer_id. No automatic fallback or grading.
export async function fetchInternalReview(origin, token, student, holds, mapping = DEFAULT_REVIEW_MAPPING, request = fetch) {
  const { customer_id: id, student_id: studentId } = student;
  validateReviewMapping(id, mapping);
  if (!studentKey(studentId) || !(holds instanceof Set) ||
      [...holds].some(held => studentKey(held) === studentKey(studentId)))
    throw Error('Student requires review');
  const data = await fetchRoster(origin, token, 'reviews/' + id, request);
  const profile = data?.profile;
  if (data?.version !== 1 || data.customerId !== id || data.studentId !== studentId || !profile ||
      !PROFILE_KEYS.every(k => Object.hasOwn(profile, k)) ||
      (profile.age !== null && (!Number.isInteger(profile.age) || profile.age < 0 || profile.age > 120)) ||
      (profile.expenseConsent !== null && typeof profile.expenseConsent !== 'boolean') ||
      ['streams','companyReasons','classification'].some(k => profile[k] !== null &&
        (!Array.isArray(profile[k]) || profile[k].some(v => typeof v !== 'string') || JSON.stringify(profile[k]).length > 20000)))
    throw Error('Invalid customer review');
  return { studentId, studentName: student.name, profile: Object.fromEntries(PROFILE_KEYS.map(k => [k, profile[k]])) };
}

// Fetch the five approved fields only for the selected student, never as part of the roster.
export async function readCustomerReview(db, id, mapping = DEFAULT_REVIEW_MAPPING, now = new Date()) {
  validateReviewMapping(id, mapping);
  const { rows } = await db.query('SELECT student_id, name, streams, birth_date, company_reasons, expense_consent, classification FROM wannav_review WHERE customer_id = $1::uuid', [id]);
  if (rows.length !== 1 || !rows[0].student_id?.trim()) throw Error('Unidentified customer');
  const row = rows[0];
  return { studentId: row.student_id, studentName: row.name, profile: {
    streams: row.streams, age: ageFromBirthDate(row.birth_date, now), companyReasons: row.company_reasons,
    expenseConsent: row.expense_consent, classification: row.classification
  } };
}
