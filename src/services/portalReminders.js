// A saved submission may still be in the portal's outbox. Do not send a false
// "missing" notice if the authoritative service cannot confirm a complete list.
export async function unsubmittedSlots(day,db,env=process.env,request=fetch) {
  const url=new URL(env.TUTOR_PORTAL_URL);
  const token=env.PORTAL_STATUS_TOKEN;
  if (url.protocol!=='https:' || url.username || url.password || url.search || url.hash || url.pathname!=='/' ||
      !token || token.length<32 || token===env.CENTRAL_API_TOKEN) throw Error('Portal status unavailable');
  url.pathname='/internal/tutor-portal/submissions';
  url.searchParams.set('date',day);
  const response=await request(url,{
    headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(8000),redirect:'error'
  });
  if(!response.ok) throw Error('Portal status unavailable');
  const {submissions}=await response.json();
  if (!Array.isArray(submissions) || submissions.some(s=>!s || s.lesson_date!==day ||
      !s.student_id || !s.lesson_time || !s.calendar_event_id)) throw Error('Invalid portal status');
  const key=s=>JSON.stringify([s.student_id,s.lesson_date,s.lesson_time,s.calendar_event_id]);
  const submitted=new Set(submissions.map(s=>s.reservation_id || key(s)));
  const {rows}=await db(`SELECT x.slot_id,x.calendar_event_id,x.student_id,x.lesson_date::text,x.lesson_time,
      s.name AS student_name,s.homeroom_tutor,x.owner_name AS tutor_name,t.team,x.email AS tutor_email
    FROM tutor_portal.slot_owners x JOIN students s USING(student_id)
    JOIN tutors t ON t.employee_id=x.employee_id
    JOIN tutor_portal.roster a USING(student_id)
    JOIN tutor_portal.accounts u ON u.email=x.email AND u.employee_id=x.employee_id
    WHERE (u.role IN ('admin','leader') OR
       (NOT a.restricted AND (x.accepted_at IS NOT NULL OR a.owner=x.employee_id)))
      AND x.lesson_date=$1 AND x.lesson_time IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM tutor_portal.receipts p WHERE p.reservation_id=x.slot_id)
      AND NOT EXISTS (SELECT 1 FROM public.lesson_reports r WHERE r.student_id=x.student_id
        AND r.lesson_date=x.lesson_date AND (r.portal_reservation_id IS NULL OR r.portal_reservation_id=x.slot_id))
    ORDER BY x.lesson_time`,[day]);
  return rows.filter(s=>!submitted.has(s.slot_id)&&!submitted.has(key(s)));
}
