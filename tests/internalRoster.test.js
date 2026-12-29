import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { customerUrl, customerIdFromUrl, prepareStudents, fetchInternalTutors, fetchInternalCustomers, readCustomerReview } from '../src/services/internalRoster.js';
import { compareRosters, holdRosterConflicts, previewTutorLinks } from '../src/services/rosterComparison.js';
import { readStudentHolds } from '../src/services/rosterHolds.js';
import { fetchInternalReview } from '../src/services/internalRoster.js';

const origin = 'https://example.test';
const row = { customer_id: randomUUID(), notion_page_id: null, student_id: 'S-1', name: '例',
  tutors: [{ name: '先生' }], contract_plan: 'PROプラン', status: 'アクティブ' };
const tutor = { employee_id: 'E1', name: '担当', tutor_name: 'A', notion_name: '先生', email: 't@example.test',
  team: 'A', status: 'アクティブ', job_type: 'Tutor' };

test('customer link uses the customer UUID, not a user-entered URL or legacy ID', () => {
  const url = customerUrl(origin, row.customer_id);
  assert.equal(customerIdFromUrl(origin, url), row.customer_id);
  for (const invalid of [url.replace('example.test','other.test'), url + '?next=bad', url + '/edit'])
    assert.throws(() => customerIdFromUrl(origin, invalid));
  assert.throws(() => customerUrl('http://example.test', row.customer_id));
});

test('preserve multiple tutors, skip planless, missing, unresolved and all duplicate records', () => {
  const { students, stats } = prepareStudents([row, { ...row, student_id: ' s－1 ' },
    { ...row, contract_plan: '　' }, { ...row, student_id: null },
    { ...row, student_id: 'S-2', tutors: [{ name: 'unknown', unresolved: true }] },
    { ...row, student_id: 'S-3', tutors: [{ name:'A' }, { name:'B' }] }], origin);
  assert.deepEqual(stats, { total:6, noPlan:1, noId:1, duplicateRows:2, multipleTutors:1, unresolved:1 });
  assert.equal(students.length, 1);
  assert.equal(students[0].homeroom_tutor, 'A, B');
});

test('customer API requires HTTPS, matching totals and unique customer IDs', async () => {
  const token = randomBytes(32).toString('base64url');
  const request = (students, count = students.length) => async (url, options) => {
    assert.equal(url, origin + '/internal/wannav/students');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    return Response.json({ version:1, count, students });
  };
  assert.deepEqual(await fetchInternalCustomers(origin, token, request([row])), [row]);
  await assert.rejects(fetchInternalCustomers('http://example.test', token, request([row])));
  await assert.rejects(fetchInternalCustomers(origin, token, request([row], 2)));
  await assert.rejects(fetchInternalCustomers(origin, token, request([row,row])));
  await assert.rejects(fetchInternalCustomers(origin, token, request([])));
  await assert.rejects(fetchInternalCustomers(origin, token, async () => new Response(null, { status:401 })));
});

test('tutor reader requires HTTPS and a complete nonempty unique roster', async () => {
  const token = randomBytes(32).toString('base64url');
  const request = data => async (url, options) => {
    assert.equal(url, origin + '/internal/wannav/tutors');
    assert.equal(options.redirect, 'error');
    assert.ok(options.headers.Authorization === 'Bearer ' + token);
    return Response.json({ version: 1, count: data.tutors.length, ...data });
  };
  assert.deepEqual(await fetchInternalTutors(origin, token, request({ tutors: [tutor] })), [tutor]);
  for (const data of [{ tutors: [] }, { tutors:[tutor,tutor] }, { tutors:[tutor], count:2 },
    { tutors:[{ ...tutor, status:'退職' }] }, { tutors:[{ ...tutor, employee_id:'' }] }])
    await assert.rejects(fetchInternalTutors(origin, token, request(data)));
  await assert.rejects(fetchInternalTutors('http://example.test', token, request({ tutors:[tutor] })));
  await assert.rejects(fetchInternalTutors(origin, token, async () => new Response(null, { status:401 })));
});

test('individual review checks both identities, mapping and holds before using a profile', async () => {
  const token = randomBytes(32).toString('base64url');
  const profile = { age:null, streams:[], companyReasons:['A'], expenseConsent:false, classification:null };
  let calls = 0;
  const request = overrides => async (url, options) => {
    calls++;
    assert.equal(url, origin + '/internal/wannav/reviews/' + row.customer_id);
    assert.equal(options.redirect,'error');
    return Response.json({ version:1, customerId:row.customer_id, studentId:row.student_id, profile, ...overrides });
  };
  const read = (holds, data, mapping) => fetchInternalReview(origin, token, row, holds, mapping, request(data));
  await assert.rejects(read(new Set([' s－1 '])));
  await assert.rejects(read(undefined));
  await assert.rejects(read(new Set(), {}, { age:{source:'block'} }));
  assert.equal(calls, 0);
  assert.deepEqual((await read(new Set())).profile,profile);
  for (const data of [{ studentId:'S2' }, { customerId:randomUUID() }, { profile:{} },
    { profile:{ ...profile, expenseConsent:'false' } }]) await assert.rejects(read(new Set(), data));
});

test('review mapping preserves false, arrays and the JST birthday boundary', async () => {
  const db = { query: async (sql, args) => {
    assert.deepEqual(args, [row.customer_id]);
    assert.ok(sql.includes('wannav_review'));
    return { rows:[{ student_id:'S-1', name:'例', streams:['雑談'], birth_date:'2000-01-01',
      company_reasons:['A','B'], expense_consent:false, classification:['A','B'] }] };
  } };
  const result = await readCustomerReview(db, row.customer_id, undefined, new Date('2026-12-31T15:00Z'));
  assert.deepEqual(result.profile, { age:27, streams:['雑談'], companyReasons:['A','B'], expenseConsent:false, classification:['A','B'] });
  await assert.rejects(readCustomerReview(db, row.customer_id, { age:{source:'block'} }));
});

test('preview counts changes without writing, sending or returning identities', async () => {
  const months = [];
  const current = { query: async (sql, params) => {
    assert.doesNotMatch(sql, /\b(INSERT|DELETE|UPDATE)\b/i);
    if (!params) return { rows: sql.includes('FROM tutors') ? [tutor] : [] };
    if (params.length === 3) return { rows: [] };
    if (JSON.parse(params[3]).length === 0) return { rows: [] };
    months.push(params.slice(0,3));
    assert.equal(JSON.parse(params[3])[0].homeroom_tutor,'先生');
    return { rows: [{ student_id: row.student_id, booking_user_id: 1 }] };
  } };
  const report = await compareRosters(current, { query: async () => ({rows:[row]}) }, [tutor], origin, new Date('2026-12-26'), new Set());
  assert.deepEqual(months, [[null,null,true],['2027-01-01','2027-02-01',true],['2026-12-01','2027-01-01',false]]);
  assert.equal(report.booking.nextLink.added,1);
  assert.equal(report.booking.nextLink.withHolds.added,0);
  assert.equal(report.holds.students.sourceOnly,1);
  assert.equal(report.students.added,1);
  assert.equal(report.activeUnmatched,0);
  assert.doesNotMatch(JSON.stringify(report), /S-1|先生|example.test/);
});

test('hold the entire current record on any conflict, including withdrawal and suspension', () => {
  const fields = ['status', 'contract_plan', 'homeroom_tutor', 'start_month', 'notion_page_id'];
  const base = { status: 'アクティブ', contract_plan: 'PROプラン', homeroom_tutor: '先生', start_month: '2026-01-01' };
  const old = ['正規退会','無断キャンセル','休会'].map((status, i) => ({ ...base, id: i, status }));
  old.push({ ...base, id: 3, contract_plan: '永久会員' }, { ...base, id: 4, homeroom_tutor: null },
    { ...base, id: 5, start_month: null }, { ...base, id: 6 }, { ...base, id: 7, notion_page_id: 'AA-BB', manual: true });
  const proposed = old.filter(x => x.id !== 6).map(x => ({ ...base, id: x.id, customer_id: randomUUID() }));
  proposed.at(-1).notion_page_id = 'aabb';
  proposed.push({ ...base, id: 8 });
  const { rows, summary } = holdRosterConflicts(old, proposed, 'id', fields);
  assert.deepEqual(summary, { matched: 1, conflicts: 6, currentOnly: 1, sourceOnly: 1, blockedReactivations: 3 });
  assert.deepEqual(rows.slice(0,7), old.slice(0,7));
  assert.equal(rows.length,8);
  assert.equal(rows[7].manual,true);
  assert.equal(rows[7].customer_id,proposed[6].customer_id);
  assert.throws(() => holdRosterConflicts(old, proposed.concat(proposed[0]), 'id', fields));
});

test('a baseline hold survives a later match, conflict or missing customer without freezing WannaV edits', () => {
  const held = new Set(['S-1']);
  const present = { student_id:'S-1', status:'休会', manual:'latest', homeroom_tutor:'先生' };
  const candidate = { ...present, customer_id:randomUUID(), tutor_person_id:randomUUID() };
  for (const source of [[candidate], [{ ...candidate, status:'アクティブ' }], []]) {
    const result = holdRosterConflicts([present], source, 'student_id', ['status'], held);
    assert.equal(result.rows[0], present);
    assert.equal(result.summary.retained, 1);
    assert.equal(previewTutorLinks(result.rows, [tutor], [tutor]).assignments.size, 0);
  }
  assert.throws(() => holdRosterConflicts([], [candidate], 'student_id', ['status'], held));
});

test('missing, truncated, duplicated and substituted hold lists stop comparison', async () => {
  await assert.rejects(compareRosters(null, null, [], origin), /hold list/);
  for (const rows of [[], ['S-1'], Array(357).fill('S-1'), Array.from({length:357}, (_,i)=>'S-'+i)])
    assert.throws(() => readStudentHolds('学籍番号,確認項目\n' + rows.join('\n')));
});

test('do not route a booking through a changed tutor email', () => {
  const updated = { ...tutor, email: 'other@example.test' };
  const safe = holdRosterConflicts([tutor], [updated], 'employee_id', ['email']);
  assert.deepEqual(safe.rows, [tutor]);
  assert.equal(safe.summary.conflicts, 1);
});

test('link a customer person to an employee only for unchanged, single-tutor students', () => {
  const id = randomUUID();
  const { students } = prepareStudents([id.toUpperCase(), id, 'bad', null].map((person, i) => ({
    ...row, student_id: String(i), tutors: [{ name:'先生', id:person }]
  })).concat({ ...row, student_id:'4', tutors:[{ name:'先生', id }, { name:'B', id }] }), origin);
  const next = [{ ...tutor, notion_name:'別の表示名', email:tutor.email.toUpperCase() }];
  const links = previewTutorLinks(students, [tutor], next);
  assert.deepEqual([...links.assignments], [['0','E1'],['1','E1']]);
  assert.equal(links.summary.linkedTutors, 1);
  assert.equal(links.summary.fallback, 3);
  const previous = students.map(({ tutor_person_id, ...s }) => ({ ...s, status:'休会' }));
  const safe = holdRosterConflicts(previous, students, 'student_id', ['status']);
  assert.equal(previewTutorLinks(safe.rows, [tutor], next).assignments.size, 0);
});

test('ambiguous assignments, duplicate contacts and inactive tutors stay on the current route', () => {
  const other = { ...tutor, employee_id:'E2', email:'b@example.test', notion_name:'B' };
  const a = { student_id:'A', tutor_person_id:randomUUID(), homeroom_tutor:'先生' };
  const b = { ...a, student_id:'B' };
  const both = [tutor,other];
  for (const [students, old, next] of [
    [[a,{ ...b, homeroom_tutor:'B' }], both, both],
    [[a,{ ...b, tutor_person_id:randomUUID() }], both, both],
    [[a], [tutor,{ ...other, notion_name:'先生' }], both],
    [[a], both, [tutor,{ ...other, email:tutor.email }]],
    [[a], both, [{ ...tutor, email:'changed@example.test' }]],
    [[a], [{ ...tutor, status:'退職' }], both],
    [[a], both, []]
  ]) assert.equal(previewTutorLinks(students, old, next).assignments.size, 0);
});
