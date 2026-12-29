// Only previously reviewed transfers with no live assignment may be seeded.
// Verify every record before the single insert. Reject conflicts, including a stale review file.
export async function importReviewedBookingMonth(client, records, month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !Array.isArray(records) ||
      !records.length || records.some(r => r.month !== month || !r.student_id || !r.employee_id ||
        !r.to || !/^[a-f0-9]{32}$/.test(r.page)) ||
      new Set(records.map(r => r.student_id)).size !== records.length)
    throw Error('Invalid reviewed handover data');
  const result = await client.query(`
    WITH requested AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb)
        AS r(student_id text, page text, employee_id text, "to" text)
    ), verified AS (
      SELECT r.student_id, a.tutor_name, a.employee_id
      FROM requested r
      JOIN students s ON s.student_id = r.student_id
        AND replace(lower(s.notion_page_id),'-','') = r.page
      JOIN booking_tutor_accounts a ON a.employee_id = r.employee_id AND a.tutor_name = r."to"
      WHERE NOT EXISTS (
        SELECT 1 FROM handover_assignments h WHERE h.student_id = r.student_id
          AND nullif(trim(h.handover_tutor_name),'') IS NOT NULL
      )
    )
    INSERT INTO booking_handover_months (student_id,effective_month,tutor_name,employee_id)
    SELECT student_id, $2::date, tutor_name, employee_id FROM verified
    WHERE (SELECT count(*) FROM verified) = $3
    RETURNING student_id
  `, [JSON.stringify(records), month + '-01', records.length]);
  if (result.rows.length !== records.length) throw Error('Unverified handover batch');
  return result.rows.length;
}
