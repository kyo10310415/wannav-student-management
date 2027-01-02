import { getPaymentReferenceYearMonth } from './funnelService.js';

// Billing publishes lesson months. The existing student API labels its two slots by settlement month.
export async function withPaymentStatuses(students, db, target, now = new Date()) {
  if (!students.length) return students;
  const jst = new Date(now.getTime() + 9 * 3600000);
  const year = target?.year ?? jst.getUTCFullYear();
  const month = target?.month ?? jst.getUTCMonth() + 1;
  const key = offset => new Date(Date.UTC(year, month - 1 + offset, 1)).toISOString().slice(0,7);
  const months = [key(-1),key(0),key(1)];
  const snapshots = new Map();
  try {
    const result = await db(`SELECT lesson_month, statuses, refreshed_at
      FROM payment_management.central_payment_status
      WHERE lesson_month = ANY($1::text[])
        AND refreshed_at BETWEEN now() - interval '30 minutes' AND now()`, [months]);
    for (const row of result.rows) snapshots.set(row.lesson_month,row);
  } catch {
    console.error('Payment management statuses unavailable');
  }
  const label = ym => ym.replace(/-0?/, '/');
  const last = label(getPaymentReferenceYearMonth(year,month));
  const current = label(months[1]);
  return students.map(student => {
    const payments = {};
    for (const [lessonMonth, snapshot] of snapshots) {
      const status = snapshot.statuses?.[student.student_id];
      if (typeof status === 'string' && status.trim()) {
        payments[lessonMonth] = { status, refreshed_at:snapshot.refreshed_at };
      }
    }
    const thisLesson = payments[months[1]], nextLesson = payments[months[2]];
    return {
      ...student, payment_by_lesson_month:payments,
      payment_status_last_month:thisLesson?.status ?? null,
      payment_year_month_last:thisLesson ? last : null,
      payment_status_current_month:nextLesson?.status ?? null,
      payment_year_month_current:nextLesson ? current : null
    };
  });
}
