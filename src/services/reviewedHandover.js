// Compile a month-specific migration preview. No changes to students, holds or assignments.
function one(rows, reason) {
  if (rows.length !== 1) throw Error(reason);
  return rows[0];
}

function uuid(value) {
  const id = String(value ?? '').replaceAll('-', '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(id)) throw Error('Invalid directory ID');
  return id;
}

const compact = name => name?.replace(/\s+/g, '');
const email = row => row.email?.trim().toLowerCase();

export function lessonMonth(value) {
  if (typeof value !== 'string') return null;
  if (/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    const instant = Date.parse(value);
    return Number.isFinite(instant) ? new Date(instant + 9 * 3600000).toISOString().slice(0,7) : null;
  }
  const date = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[ T])/.exec(value);
  if (!date) return null;
  const day = [date[1], date[2].padStart(2,'0'), date[3].padStart(2,'0')].join('-');
  const instant = Date.parse(day);
  return Number.isFinite(instant) && new Date(instant).toISOString().startsWith(day) ? day.slice(0,7) : null;
}

// Join by Notion person ID, including historical employees. Never infer identity from a label.
export function resolveTutorIds(customers, employees) {
  const result = new Map();
  for (const customer of customers) {
    const page = uuid(customer.page);
    if (!customer.student_id || result.has(page)) throw Error('Invalid or duplicate customer page');
    const person = uuid(one(customer.people, 'Expected one assigned Tutor'));
    const employee = one(employees.filter(e => e.people.some(p => uuid(p) === person)),
      'Missing or ambiguous Tutor ID');
    result.set(page, { customer, employee, person });
  }
  return result;
}

export function reviewedHandover({ month, directory, students, employees, tutors, transfers }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !transfers.length) throw Error('Invalid handover scope');
  const assignments = new Map();
  for (const transfer of transfers) {
    const page = uuid(transfer.page);
    const student = one(students.filter(s => uuid(s.notion_page_id) === page), 'Missing or duplicate student');
    const id = student.student_id;
    const entry = directory.get(page);
    if (!id || students.filter(s => s.student_id === id).length !== 1 ||
        assignments.has(id) || entry?.customer.student_id !== id ||
        (transfer.student_id && transfer.student_id !== id) ||
        !compact(student.name) || compact(student.name) !== compact(transfer.name) ||
        student.status !== 'アクティブ' || !student.contract_plan?.trim() ||
        entry.employee.nick !== transfer.from || !transfer.from || !transfer.to || transfer.from === transfer.to)
      throw Error('Handover identity mismatch');

    // The transfer sheet stores a nickname. Resolve it among active staff only,
    // then verify the employee page against the local Tutor and booking user.
    const target = one(employees.filter(e => e.active && e.nick === transfer.to), 'Ambiguous recipient');
    const tutor = one(tutors.filter(t => t.notion_page_id && uuid(t.notion_page_id) === uuid(target.page)),
      'Missing or ambiguous employee page');
    if (!tutor.employee_id || tutor.tutor_name !== transfer.to || tutor.status !== 'アクティブ' ||
        !tutor.job_type?.includes('Tutor') || !email(tutor) || !tutor.user_id ||
        tutor.job_title === '契約解除' || !tutor.notion_name?.trim() ||
        tutors.filter(t => email(t) === email(tutor)).length !== 1 ||
        tutors.filter(t => t.notion_name === tutor.notion_name).length !== 1)
      throw Error('Unverified calendar or booking user');
    assignments.set(id, { student_id:id, page, person:entry.person, from:entry.employee.nick,
      to:tutor.tutor_name, employee_id:tutor.employee_id, month, label:tutor.notion_name,
      email:email(tutor), handover:true });
  }

  return {
    assignments,
    // Never persist booking labels, emails or URLs in the migration file.
    migrationRows() {
      return [...assignments.values()].map(({student_id,page,person,from,to,employee_id,month}) =>
        ({student_id,page,person,from,to,employee_id,month}));
    },
    calendarFor(lesson) {
      if (lessonMonth(lesson.lesson_date) === month)
        return assignments.get(lesson.student_id);
    },
    studentsFor(targetMonth) {
      return students.map(s => {
        const assignment = assignments.get(s.student_id);
        return targetMonth === month && assignment ? {...s, homeroom_tutor:assignment.label} : s;
      });
    }
  };
}
