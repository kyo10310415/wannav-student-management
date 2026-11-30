import { query } from '../db/connection.js';

export async function getTutorMonthlyActivity(year, month) {
  const startDate = new Date(year, month - 1, 1);
  const endDate = new Date(year, month, 0, 23, 59, 59);
  startDate.toISOString();
  endDate.toISOString();

  // Get helper request counts (status='pending' or 'accepted' or 'completed')
  // Group by requesting_tutor_id (the tutor who requested help)
  const helperRequestResult = await query(`
    SELECT
      requesting_tutor_id as tutor_id,
      COUNT(*) as request_count
    FROM helper_requests
    WHERE created_at >= $1 AND created_at <= $2
    GROUP BY requesting_tutor_id
  `, [startDate, endDate]);

  // Get helper accepted counts
  // Group by accepted_by_tutor_id (the tutor who accepted the request)
  const helperAcceptedResult = await query(`
    SELECT
      accepted_by_tutor_id as tutor_id,
      COUNT(*) as accepted_count
    FROM helper_requests
    WHERE created_at >= $1 AND created_at <= $2
      AND status IN ('accepted', 'completed')
      AND accepted_by_tutor_id IS NOT NULL
    GROUP BY accepted_by_tutor_id
  `, [startDate, endDate]);

  // Get reschedule counts
  // absence_requests テーブルの absence_type='reschedule' から集計
  // year/month カラムで絞り込む（lessons テーブルには reschedule カラムが存在しない）
  const rescheduleResult = await query(`
    SELECT
      tutor_name,
      COUNT(*) as reschedule_count
    FROM absence_requests
    WHERE year = $1 AND month = $2
      AND absence_type = 'reschedule'
    GROUP BY tutor_name
  `, [year, month]);

  // Build result object: tutor_id (employee_id) -> counts
  const result = Object.create(null);

  // Add helper request counts
  helperRequestResult.rows.forEach(row => {
    if (!result[row.tutor_id]) {
      result[row.tutor_id] = { helperRequestCount: 0, helperAcceptedCount: 0, rescheduleCount: 0 };
    }
    result[row.tutor_id].helperRequestCount = parseInt(row.request_count);
  });

  // Add helper accepted counts
  helperAcceptedResult.rows.forEach(row => {
    if (!result[row.tutor_id]) {
      result[row.tutor_id] = { helperRequestCount: 0, helperAcceptedCount: 0, rescheduleCount: 0 };
    }
    result[row.tutor_id].helperAcceptedCount = parseInt(row.accepted_count);
  });

  // Add reschedule counts (by tutor_name, not email)
  const rescheduleByName = Object.create(null);
  rescheduleResult.rows.forEach(row => {
    rescheduleByName[row.tutor_name] = parseInt(row.reschedule_count);
  });

  return { byEmployeeId: result, rescheduleByName };
}
