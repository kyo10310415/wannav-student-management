import { fetchLessonsFromSheet, getSheets } from './sheetsService.js';
import { loadHandoverCalendars } from './calendarHandover.js';
import { loadOccurrences, lessonDay } from './lessonOccurrences.js';

// Populate only empty ownership fields. Do not replay past edits/deletions to operational lessons.
export async function backfillCalendars(query,env) {
  const sheet=env.GOOGLE_SHEET_ID;
  const raw=await fetchLessonsFromSheet(sheet);
  const {lessons}=env.BOOKING_HANDOVER_BY_MONTH==='true'
    ? await loadOccurrences(getSheets(),sheet,raw,query) : {lessons:raw};
  const {rows}=await query(`SELECT s.student_id,s.homeroom_tutor,t.email AS tutor_email
    FROM students s LEFT JOIN tutors t ON t.notion_name=s.homeroom_tutor`);
  const current=new Map();
  for (const row of rows) if (row.tutor_email)
    current.set(row.student_id,current.has(row.student_id)?null:{email:row.tutor_email});
  const assignments=env.BOOKING_HANDOVER_BY_MONTH==='true'||env.CALENDAR_HANDOVER_IMPORT==='true'
    ? await loadHandoverCalendars(query,current,rows,env) : undefined;
  return matchCalendars(query,lessons,current,assignments);
}

export async function matchCalendars(query,lessons,current,assignments) {
  const candidates=[];
  for (const l of lessons) {
    if (l.reminderTutor || !l.tutor_email || !l.calendar_event_id || !l.student_id) continue;
    const assigned=assignments?.calendarFor(l);
    const expected=assigned===undefined?current.get(l.student_id):assigned;
    const email=l.tutor_email.trim().toLowerCase();
    const day=lessonDay(l.lesson_date);
    const time=l.lesson_time||l.lesson_date?.split(' ')[1];
    if (!day || !time || !email || email!==expected?.email?.trim().toLowerCase()) continue;
    candidates.push({event:l.calendar_event_id,student:l.student_id,day,time,email});
  }
  if (!candidates.length) return 0;
  const result=await query(`WITH candidates AS (
    SELECT event,student,day,tutor_portal.slot_time(NULL,tm) AS time,min(email) AS email
    FROM (SELECT event,student,day,"time" AS tm,email FROM jsonb_to_recordset($1::jsonb)
      AS x(event text,student text,day text,"time" text,email text)) data
    GROUP BY event,student,day,tutor_portal.slot_time(NULL,tm) HAVING count(distinct email)=1
  )
  UPDATE public.tutor_portal_slots s SET calendar_email=c.email
    FROM candidates c WHERE s.calendar_event_id=c.event AND s.student_id=c.student
      AND s.lesson_date::text=c.day AND s.lesson_time=c.time AND s.closed_at IS NULL
      AND s.calendar_email IS NULL AND (SELECT count(*) FROM tutor_portal.accounts a
        WHERE a.email=c.email AND a.employee_id IS NOT NULL)=1`,[JSON.stringify(candidates)]);
  return result.rowCount;
}
