import { Hono } from 'hono';
import { query } from '../db/connection.js';
import { fetchTutors } from '../services/notionService.js';
import { fetchTutorsFromCache, fetchSatisfactionFromCache, getCacheSyncTime } from '../services/cacheService.js';
import { aggregateSatisfactionByTutorMonth, getJstDateParts } from '../services/tutorSatisfactionService.js';
import { getHistoricalTutorDenominators } from '../services/tutorSatisfactionHistoryService.js';
import {
  aggregateMinutesQualityEvaluations,
  isVerifiedMinutesQualityEvaluation,
  normalizeMinutesQualityEvaluation
} from '../services/minutesQualityService.js';
import { exportTutorQualitySnapshot } from '../services/tutorQualityExportService.js';
import { weeklyTutorSnapshot } from '../jobs/tutorWeeklySnapshot.js';

const app = new Hono();

async function readTutorExportBody(c) {
  try { const body = await c.req.json(); return body && typeof body === 'object' && !Array.isArray(body) ? body : null; }
  catch { return null; }
}
function validSatisfactionExport(rows, months, manual) {
  const text = value => typeof value === 'string' && !value.includes('\u0000') && !/^\s*=/.test(value);
  const cell = value => value === null || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)) || text(value);
  return Array.isArray(rows) && rows.length > 0 && rows.length <= 10000 &&
    rows.every(row => Array.isArray(row) && row.length > 0 && row.length <= 512 && row.every(cell)) &&
    Array.isArray(months) && months.length > 0 && months.length <= 500 &&
    months.every(value => text(value) && value.trim()) &&
    (manual === undefined || typeof manual === 'boolean');
}

async function requireTutorQualityExportAuth(c, next) {
  const sessionToken = c.req.header('Authorization')?.replace('Bearer ', '');
  if (!sessionToken) {
    return c.json({ success: false, error: '認証が必要です' }, 401);
  }

  let sessionResult;
  try {
    sessionResult = await query(
    `SELECT 1
       FROM sessions
      WHERE session_token = $1
        AND expires_at > NOW()`,
    [sessionToken]
    );
  } catch {
    console.error('[Tutors] Quality export session lookup failed');
    return c.json({ success: false, error: 'Tutor operation failed' }, 500);
  }
  if (sessionResult.rows.length === 0) {
    return c.json({ success: false, error: 'セッションが無効です' }, 401);
  }

  await next();
}

/**
 * GET /api/tutors
 * Get all tutors
 */
app.get('/', async (c) => {
  try {
    const result = await query(
      `SELECT
         t.*,
         EXISTS (
           SELECT 1
           FROM users u
           WHERE LOWER(u.email) = LOWER(t.email)
             AND COALESCE(u.job_title, '') <> '契約解除'
         ) AS is_assignable
       FROM tutors t
       ORDER BY t.name ASC`
    );
    
    return c.json({
      success: true,
      data: result.rows,
      count: result.rows.length
    });
  } catch (error) {
    console.error("Error fetching tutors:");
    return c.json({
      success: false,
      error: 'Tutor operation failed'
    }, 500);
  }
});

/**
 * GET /api/tutors/sync
 * Sync tutors from cache spreadsheet to database (fast)
 */
app.get('/sync', async (c) => {
  try {
    const cacheSpreadsheetId = process.env.GOOGLE_CACHE_SHEET_ID || process.env.GOOGLE_SHEET_ID;
    
    if (!cacheSpreadsheetId) {
      return c.json({
        success: false,
        error: 'GOOGLE_CACHE_SHEET_ID or GOOGLE_SHEET_ID not configured'
      }, 400);
    }
    
    // Get last sync time
    let syncMeta = null;
    try {
      syncMeta = await getCacheSyncTime(cacheSpreadsheetId);
      console.log("Cache last sync:");
    } catch (error) {
      console.warn("Warning: Could not get cache sync time:");
      // Continue without sync time
    }
    
    // Fetch tutors from cache
    let tutors = [];
    try {
      tutors = await fetchTutorsFromCache(cacheSpreadsheetId);
    } catch (error) {
      console.error("Error fetching tutors from cache:");
      // Google API が一時的に失敗した場合はDBの既存データで続行
      console.warn("⚠️ Cache unavailable — skipping tutor sync, using existing DB data");
      return c.json({
        success: true,
        message: 'Cache unavailable (Google API error) — using existing DB data',
        count: 0,
        errors: 0,
        skipped: 0,
        deleted: 0,
        lastCacheSync: null,
        cache_error: true
      });
    }
    
    // Filter out tutors without employee_id or name
    const skippedTutors = [];
    const validTutors = tutors.filter(tutor => {
      if (!tutor.employee_id) {
        skippedTutors.push({
          reason: 'no_employee_id',
          name: tutor.name || 'Unknown',
          email: tutor.email,
          notion_page_id: tutor.notion_page_id
        });
        return false;
      }
      if (!tutor.name) {
        skippedTutors.push({
          reason: 'no_name',
          employee_id: tutor.employee_id,
          email: tutor.email,
          notion_page_id: tutor.notion_page_id
        });
        return false;
      }
      return true;
    });

    console.log("[Tutors] Tutor cache loaded");
    
    // Get list of employee_ids from cache
    const cacheEmployeeIds = validTutors.map(t => t.employee_id);
    console.log("[Tutors] Valid employee IDs prepared");
    
    // Upsert tutors into database
    // ⚠️ 重要: responsible_section / student_capacity は手動入力値のため
    //   DO UPDATE SET に含めない（同期で上書きしない）
    //   monthly_available_hours もキャッシュにないため上書きしない
    let successCount = 0;
    let errorCount = 0;

    for (const tutor of validTutors) {
      try {
        await query(
          `INSERT INTO tutors 
            (employee_id, name, tutor_name, email, team, notion_name, job_type, status, notion_page_id, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP)
          ON CONFLICT (employee_id) 
          DO UPDATE SET
            name = EXCLUDED.name,
            tutor_name = EXCLUDED.tutor_name,
            email = EXCLUDED.email,
            team = EXCLUDED.team,
            notion_name = EXCLUDED.notion_name,
            job_type = EXCLUDED.job_type,
            status = EXCLUDED.status,
            notion_page_id = EXCLUDED.notion_page_id,
            updated_at = CURRENT_TIMESTAMP
            -- responsible_section: 手動入力値のため同期で上書きしない
            -- student_capacity: 手動入力値のため同期で上書きしない
            -- monthly_available_hours: キャッシュにないため同期で上書きしない`,
          [
            tutor.employee_id,
            tutor.name,
            tutor.tutor_name,
            tutor.email,
            tutor.team,
            tutor.notion_name,
            tutor.job_type,
            tutor.status,
            tutor.notion_page_id
          ]
        );
        successCount++;
      } catch (error) {
        console.error("[Tutors] Tutor insert failed");
        errorCount++;
      }
    }
    
    // 同期元に存在しないTutorも履歴・手入力値を保持し、物理削除しない。
    // 空・不正なキャッシュや部分的な更新失敗時には非アクティブ化しない。
    const deletedCount = 0;
    let deactivatedCount = 0;
    try {
      // Get all tutors from database
      const dbTutorsResult = await query('SELECT employee_id, status FROM tutors');
      const dbEmployeeIds = dbTutorsResult.rows.map(row => row.employee_id);
      
      // Find employee_ids that are in DB but not in cache
      const toDeactivate = dbTutorsResult.rows.filter(row =>
        row.status === 'アクティブ' && !cacheEmployeeIds.includes(row.employee_id)
      ).map(row => row.employee_id);
      
      if (toDeactivate.length > 0) {
        // 既存の20%上限を維持し、大量欠落時は自動反映しない。
        const deactivationRatio = toDeactivate.length / dbEmployeeIds.length;
        if (validTutors.length === 0 || skippedTutors.length > 0 || errorCount > 0 || deactivationRatio > 0.2) {
          console.warn("[Tutors] Tutor deactivation skipped: cache validation or safety threshold");
        } else {
          console.log("[Tutors] Tutor deactivation candidates prepared");
          
          // 外部キー参照・手入力値を残したままステータスのみ変更する。
          for (const employeeId of toDeactivate) {
            try {
              const result = await query(
                "UPDATE tutors SET status = '非アクティブ', updated_at = CURRENT_TIMESTAMP WHERE employee_id = $1 AND status = 'アクティブ' RETURNING employee_id",
                [employeeId]
              );
              deactivatedCount += result.rows.length;
              console.log("[Tutors] Tutor deactivated");
            } catch (deleteError) {
              console.error("[Tutors] Tutor deactivation failed");
            }
          }
        }
      } else {
        console.log("No tutors to deactivate");
      }
    } catch (deleteCheckError) {
      console.error("Error checking for tutors to deactivate:");
    }
    
    return c.json({
      success: true,
      message: `Synced ${successCount} tutors from cache (${errorCount} errors, ${skippedTutors.length} skipped, ${deactivatedCount} deactivated)`,
      count: successCount,
      errors: errorCount,
      skipped: skippedTutors.length,
      deleted: deletedCount,
      deactivated: deactivatedCount,
      lastCacheSync: syncMeta?.lastSync
    });
  } catch (error) {
    console.error("Error syncing tutors:");
    return c.json({
      success: false,
      error: 'Tutor operation failed'
    }, 500);
  }
});

/**
 * GET /api/tutors/quality/monthly/:employeeId/:year/:month
 * Tutorごとの議事録品質評価を月次集計する。
 */
app.get('/quality/monthly/:employeeId/:year/:month', async (c) => {
  try {
    const employeeId = c.req.param('employeeId');
    const yearParam = c.req.param('year');
    const monthParam = c.req.param('month');
    const year = Number(yearParam);
    const month = Number(monthParam);

    if (
      !employeeId ||
      !/^\d{4}$/.test(yearParam) ||
      !/^\d{1,2}$/.test(monthParam) ||
      !Number.isInteger(year) ||
      year < 2000 ||
      year > 2100 ||
      !Number.isInteger(month) ||
      month < 1 ||
      month > 12
    ) {
      return c.json({ success: false, error: 'Invalid tutor or year/month' }, 400);
    }

    const tutorResult = await query(
      `SELECT employee_id, tutor_name, notion_name, name, email
         FROM tutors
        WHERE employee_id = $1`,
      [employeeId]
    );
    if (tutorResult.rows.length === 0) {
      return c.json({ success: false, error: 'Tutor not found' }, 404);
    }

    const tutor = tutorResult.rows[0];
    const tutorIdentifiers = [...new Set([
      tutor.tutor_name,
      tutor.notion_name,
      tutor.name,
      tutor.email
    ].filter(Boolean))];
    const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    const endDate = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;

    const minutesResult = await query(
      `SELECT id, student_id, student_name, lesson_date::text AS lesson_date,
              tutor_name, tutor_employee_id, quality_evaluation
         FROM minutes
        WHERE lesson_date >= $1::date
          AND lesson_date < $2::date
          AND (
            tutor_employee_id = $3
            OR (tutor_employee_id IS NULL AND tutor_name = ANY($4::text[]))
          )
        ORDER BY lesson_date DESC, student_name ASC`,
      [startDate, endDate, employeeId, tutorIdentifiers]
    );

    const summary = aggregateMinutesQualityEvaluations(minutesResult.rows);
    const lessons = minutesResult.rows.map(row => {
      const verified = isVerifiedMinutesQualityEvaluation(row.quality_evaluation);
      return {
        ...row,
        legacyQualityEvaluation: Boolean(row.quality_evaluation) && !verified,
        quality_evaluation: verified
          ? normalizeMinutesQualityEvaluation(row.quality_evaluation)
          : null
      };
    });

    return c.json({
      success: true,
      data: {
        tutor: {
          employeeId: tutor.employee_id,
          tutorName: tutor.tutor_name || tutor.name || tutor.notion_name
        },
        year,
        month,
        ...summary,
        lessons
      }
    });
  } catch (error) {
    console.error("Error fetching monthly tutor quality:");
    return c.json({ success: false, error: 'Tutor operation failed' }, 500);
  }
});

/**
 * POST /api/tutors/quality/export
 * 選択月の品質評価（全体・Tutor別）を専用シートへ追記する。
 */
app.post('/quality/export', requireTutorQualityExportAuth, async (c) => {
  try {
    const body = await readTutorExportBody(c);
    if (!body || !['number', 'string'].includes(typeof body.year) || !['number', 'string'].includes(typeof body.month)) {
      return c.json({ success: false, error: 'Invalid year/month' }, 400);
    }
    const { year: rawYear, month: rawMonth } = body;
    const year = Number(rawYear);
    const month = Number(rawMonth);

    if (
      !Number.isInteger(year)
      || year < 2000
      || year > 2100
      || !Number.isInteger(month)
      || month < 1
      || month > 12
    ) {
      return c.json({ success: false, error: 'Invalid year/month' }, 400);
    }

    const result = await exportTutorQualitySnapshot(year, month);
    return c.json({ success: true, ...result });
  } catch (error) {
    console.error("Error exporting tutor quality:");
    return c.json({ success: false, error: 'Tutor operation failed' }, 500);
  }
});

/**
 * GET /api/tutors/:id
 * Get tutor by employee_id
 */
app.get('/:id', async (c) => {
  try {
    const employeeId = c.req.param('id');
    
    const result = await query(
      'SELECT * FROM tutors WHERE employee_id = $1',
      [employeeId]
    );
    
    if (result.rows.length === 0) {
      return c.json({
        success: false,
        error: 'Tutor not found'
      }, 404);
    }
    
    return c.json({
      success: true,
      data: result.rows[0]
    });
  } catch (error) {
    console.error("Error fetching tutor:");
    return c.json({
      success: false,
      error: 'Tutor operation failed'
    }, 500);
  }
});

/**
 * PUT /api/tutors/:id/capacity
 * Update tutor student capacity
 */
app.put('/:id/capacity', async (c) => {
  try {
    const employeeId = c.req.param('id');
    const { student_capacity } = await c.req.json();
    
    // Validate student_capacity
    if (student_capacity !== null && (isNaN(student_capacity) || student_capacity < 0)) {
      return c.json({
        success: false,
        error: 'Invalid student_capacity value'
      }, 400);
    }
    
    const result = await query(
      `UPDATE tutors 
       SET student_capacity = $1, updated_at = CURRENT_TIMESTAMP 
       WHERE employee_id = $2 
       RETURNING *`,
      [student_capacity, employeeId]
    );
    
    if (result.rows.length === 0) {
      return c.json({
        success: false,
        error: 'Tutor not found'
      }, 404);
    }
    
    return c.json({
      success: true,
      data: result.rows[0]
    });
  } catch (error) {
    console.error("Error updating tutor capacity:");
    return c.json({
      success: false,
      error: 'Tutor operation failed'
    }, 500);
  }
});

/**
 * PUT /api/tutors/:id/section
 * Update tutor responsible_section (担当セクション: Pro / A / B / C)
 */
app.put('/:id/section', async (c) => {
  try {
    const employeeId = c.req.param('id');
    const { responsible_section } = await c.req.json();

    // Validate: null（未設定）または Pro/A/B/C のみ許可
    const allowed = [null, '', 'Pro', 'A', 'B', 'C'];
    if (!allowed.includes(responsible_section)) {
      return c.json({ success: false, error: 'Invalid responsible_section value' }, 400);
    }

    const result = await query(
      `UPDATE tutors
         SET responsible_section = $1, updated_at = CURRENT_TIMESTAMP
       WHERE employee_id = $2
       RETURNING *`,
      [responsible_section || null, employeeId]
    );

    if (result.rows.length === 0) {
      return c.json({ success: false, error: 'Tutor not found' }, 404);
    }

    return c.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error("Error updating tutor section:");
    return c.json({ success: false, error: 'Tutor operation failed' }, 500);
  }
});

/**
 * GET /api/tutors/satisfaction/all
 * Get satisfaction data for all tutors with monthly averages
 */
app.get('/satisfaction/all', async (c) => {
  try {
    const cacheSpreadsheetId = process.env.GOOGLE_CACHE_SHEET_ID || process.env.GOOGLE_SHEET_ID;
    
    if (!cacheSpreadsheetId) {
      return c.json({
        success: false,
        error: 'GOOGLE_CACHE_SHEET_ID or GOOGLE_SHEET_ID not configured'
      }, 400);
    }
    
    // Fetch satisfaction data from cache
    let satisfactionData = [];
    try {
      satisfactionData = await fetchSatisfactionFromCache(cacheSpreadsheetId);
      console.log("[Tutors] Satisfaction cache loaded");
    } catch (error) {
      console.error("⚠️ fetchSatisfactionFromCache failed:");
      console.error("  Error code:");
      return c.json({ success: true, data: {}, cache_error: true, cache_error_message: 'Tutor operation failed' });
    }
    
    const result = aggregateSatisfactionByTutorMonth(satisfactionData);
    
    return c.json({
      success: true,
      data: result
    });
  } catch (error) {
    console.error("Error fetching satisfaction data:");
    return c.json({
      success: false,
      error: 'Tutor operation failed'
    }, 500);
  }
});

app.get('/satisfaction/denominators/:year/:month', async (c) => {
  const yearParam = c.req.param('year');
  const monthParam = c.req.param('month');
  const year = Number(yearParam);
  const month = Number(monthParam);
  const today = getJstDateParts();
  if (!/^\d{4}$/.test(yearParam) || year < 1 || !/^\d{1,2}$/.test(monthParam) ||
      month < 1 || month > 12 || year * 12 + month >= today.year * 12 + today.month) {
    return c.json({ success: false, error: 'Invalid past year/month' }, 400);
  }

  try {
    const data = await getHistoricalTutorDenominators(year, month);
    return c.json({ success: true, data });
  } catch {
    console.error('[Tutors] Historical satisfaction denominators unavailable');
    return c.json({ success: false, error: 'Tutor operation failed' }, 500);
  }
});

/**
 * GET /api/tutors/monthly-stats/:year/:month
 * Get monthly helper request, accepted, and reschedule counts for all tutors
 */
app.get('/monthly-stats/:year/:month', async (c) => {
  try {
    const year = parseInt(c.req.param('year'));
    const month = parseInt(c.req.param('month'));
    
    if (!year || !month || month < 1 || month > 12) {
      return c.json({
        success: false,
        error: 'Invalid year or month'
      }, 400);
    }
    
    // Calculate start and end dates for the month
    const startDate = new Date(year, month - 1, 1);
    const endDate = new Date(year, month, 0, 23, 59, 59);
    
    console.log("[Tutors] Monthly statistics requested");
    // Preserve the date validation previously performed while logging.
    startDate.toISOString();
    endDate.toISOString();
    console.log("[Tutors] Monthly statistics dates prepared");
    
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
    const result = {};
    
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
    const rescheduleByName = {};
    rescheduleResult.rows.forEach(row => {
      rescheduleByName[row.tutor_name] = parseInt(row.reschedule_count);
    });
    
    console.log("[Tutors] Helper requests loaded");
    console.log("[Tutors] Helper acceptances loaded");
    console.log("[Tutors] Reschedule statistics loaded");
    
    return c.json({
      success: true,
      data: {
        byEmployeeId: result,
        rescheduleByName
      }
    });
  } catch (error) {
    console.error("Error fetching monthly tutor stats:");
    return c.json({
      success: false,
      error: 'Tutor operation failed'
    }, 500);
  }
});

/**
 * POST /api/tutors/export-satisfaction
 * Export tutor satisfaction data to Google Spreadsheet
 * If isManualExport=true: Export all historical data to dedicated spreadsheet
 * If isManualExport=false (monthly auto): Append new month's data to existing sheet
 */
app.post('/export-satisfaction', async (c) => {
  try {
    console.log("[Export] Starting satisfaction export...");
    const body = await readTutorExportBody(c);
    if (!body) return c.json({ success: false, error: 'Invalid data format' }, 400);
    const { rows, sortedMonths, isManualExport, rowGroupSize: requestedRowGroupSize } = body;
    const rowGroupSize = Number.isInteger(requestedRowGroupSize) && requestedRowGroupSize >= 1 && requestedRowGroupSize <= 10
      ? requestedRowGroupSize
      : 3;
    
    console.log("[Export] Received data:");
    
    if (!validSatisfactionExport(rows, sortedMonths, isManualExport)) {
      console.error("[Export] Invalid data format:");
      return c.json({
        success: false,
        error: 'Invalid data format'
      }, 400);
    }
    
    console.log("[Export] Initializing Google Sheets API...");
    const { google } = await import('googleapis');
    const sheets = google.sheets('v4');
    
    // Get service account credentials
    if (!process.env.GOOGLE_CREDENTIALS_JSON) {
      console.error("[Export] GOOGLE_CREDENTIALS_JSON not set");
      return c.json({
        success: false,
        error: 'GOOGLE_CREDENTIALS_JSON not configured'
      }, 500);
    }
    
    const credString = process.env.GOOGLE_CREDENTIALS_JSON.trim();
    let credentials;
    
    // Try to parse as base64 first, then as plain JSON
    try {
      if (credString.startsWith('{')) {
        credentials = JSON.parse(credString);
      } else {
        credentials = JSON.parse(Buffer.from(credString, 'base64').toString('utf-8'));
      }
    } catch (parseError) {
      console.error("[Export] Failed to parse credentials:");
      return c.json({
        success: false,
        error: 'Invalid credentials format'
      }, 500);
    }
    
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/spreadsheets']
    });
    
    const authClient = await auth.getClient();
    console.log("[Export] Authentication successful");
    
    // Use dedicated satisfaction spreadsheet
    const spreadsheetId = process.env.TUTOR_SATISFACTION_SHEET_ID || '1qlvFeFXYaA4Ul6R93qa7CiT4fdJHbrppUiI1tNl7bxg';
    console.log("[Export] Using spreadsheet:");
    
    if (isManualExport) {
      // Manual export: Create new sheet with all historical data
      const now = new Date();
      const sheetName = `Tutor満足度_${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
      
      console.log("[Export] Creating new sheet:");
      console.log("[Export] Data dimensions:");
      
      // Create new sheet
      console.log("[Export] Step 1: Creating sheet...");
      const addSheetResponse = await sheets.spreadsheets.batchUpdate({
        auth: authClient,
        spreadsheetId,
        resource: {
          requests: [{
            addSheet: {
              properties: {
                title: sheetName,
                gridProperties: {
                  rowCount: rows.length + 10,
                  columnCount: sortedMonths.length + 5
                }
              }
            }
          }]
        }
      });
      
      const newSheetId = addSheetResponse.data.replies[0].addSheet.properties.sheetId;
      console.log("[Export] Sheet created with ID:");
      
      // Write data
      console.log("[Export] Step 2: Writing data...");
      await sheets.spreadsheets.values.update({
        auth: authClient,
        spreadsheetId,
        range: `${sheetName}!A1`,
        valueInputOption: 'USER_ENTERED',
        resource: {
          values: rows
        }
      });
      console.log("[Export] Data written successfully");
      
      // Apply formatting
      console.log("[Export] Step 3: Applying formatting...");
      const requests = [];
      
      // Freeze header row and first 2 columns
      requests.push({
        updateSheetProperties: {
          properties: {
            sheetId: newSheetId,
            gridProperties: {
              frozenRowCount: 1,
              frozenColumnCount: 2
            }
          },
          fields: 'gridProperties.frozenRowCount,gridProperties.frozenColumnCount'
        }
      });
      
      // Merge cells for each tutor's metric rows in column A.
      console.log("[Export] Adding merge requests for");
      for (let i = 1; i < rows.length; i += rowGroupSize) {
        requests.push({
          mergeCells: {
            range: {
              sheetId: newSheetId,
              startRowIndex: i,
              endRowIndex: Math.min(i + rowGroupSize, rows.length),
              startColumnIndex: 0,
              endColumnIndex: 1
            },
            mergeType: 'MERGE_ALL'
          }
        });
      }
      
      // Apply formatting
      console.log("[Export] Applying");
      await sheets.spreadsheets.batchUpdate({
        auth: authClient,
        spreadsheetId,
        resource: {
          requests
        }
      });
      console.log("[Export] Formatting applied successfully");
      
      const spreadsheetUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${newSheetId}`;
      
      console.log("[Tutors] Manual satisfaction export completed");
      console.log("[Tutors] Spreadsheet link generated");
      
      return c.json({
        success: true,
        spreadsheetUrl,
        sheetName
      });
    } else {
      // Monthly auto export: Append new month's data to existing sheet
      const sheetName = 'Tutor満足度';
      const newMonth = sortedMonths[sortedMonths.length - 1]; // Last month is the new one
      
      // Check if sheet exists
      const spreadsheetMetadata = await sheets.spreadsheets.get({
        auth: authClient,
        spreadsheetId
      });
      
      let sheetId;
      const existingSheet = spreadsheetMetadata.data.sheets.find(s => s.properties.title === sheetName);
      
      if (!existingSheet) {
        // Create new sheet if it doesn't exist
        const addSheetResponse = await sheets.spreadsheets.batchUpdate({
          auth: authClient,
          spreadsheetId,
          resource: {
            requests: [{
              addSheet: {
                properties: {
                  title: sheetName,
                  gridProperties: {
                    rowCount: rows.length + 10,
                    columnCount: 50
                  }
                }
              }
            }]
          }
        });
        
        sheetId = addSheetResponse.data.replies[0].addSheet.properties.sheetId;
        
        // Write initial data (header + all rows)
        await sheets.spreadsheets.values.update({
          auth: authClient,
          spreadsheetId,
          range: `${sheetName}!A1`,
          valueInputOption: 'USER_ENTERED',
          resource: {
            values: rows
          }
        });
        
        // Apply initial formatting
        await sheets.spreadsheets.batchUpdate({
          auth: authClient,
          spreadsheetId,
          resource: {
            requests: [
              {
                updateSheetProperties: {
                  properties: {
                    sheetId,
                    gridProperties: {
                      frozenRowCount: 1,
                      frozenColumnCount: 2
                    }
                  },
                  fields: 'gridProperties.frozenRowCount,gridProperties.frozenColumnCount'
                }
              }
            ]
          }
        });
        
        // Merge cells for tutor names
        const mergeRequests = [];
        for (let i = 1; i < rows.length; i += rowGroupSize) {
          mergeRequests.push({
            mergeCells: {
              range: {
                sheetId,
                startRowIndex: i,
                endRowIndex: Math.min(i + rowGroupSize, rows.length),
                startColumnIndex: 0,
                endColumnIndex: 1
              },
              mergeType: 'MERGE_ALL'
            }
          });
        }
        
        if (mergeRequests.length > 0) {
          await sheets.spreadsheets.batchUpdate({
            auth: authClient,
            spreadsheetId,
            resource: {
              requests: mergeRequests
            }
          });
        }
        
        console.log("[Tutors] Satisfaction sheet created");
      } else {
        // Sheet exists, append new month's data
        sheetId = existingSheet.properties.sheetId;
        
        // Read existing data to find the next column
        const existingData = await sheets.spreadsheets.values.get({
          auth: authClient,
          spreadsheetId,
          range: `${sheetName}!A1:ZZ1`
        });
        
        const headerRow = existingData.data.values ? existingData.data.values[0] : [];
        const nextColumnIndex = headerRow.length;
        const nextColumnLetter = getColumnLetter(nextColumnIndex);
        
        // Check if the new month already exists
        if (headerRow.includes(newMonth)) {
          console.log("[Tutors] Existing month skipped");
          return c.json({
            success: true,
            message: `Month ${newMonth} already exists`,
            spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${sheetId}`
          });
        }
        
        // Append new month header
        await sheets.spreadsheets.values.update({
          auth: authClient,
          spreadsheetId,
          range: `${sheetName}!${nextColumnLetter}1`,
          valueInputOption: 'USER_ENTERED',
          resource: {
            values: [[newMonth]]
          }
        });
        
        // Append new month data for each tutor
        const dataRows = rows.slice(1); // Skip header row
        const updateData = dataRows.map(row => [row[row.length - 1]]); // Last column is the new month
        
        await sheets.spreadsheets.values.update({
          auth: authClient,
          spreadsheetId,
          range: `${sheetName}!${nextColumnLetter}2`,
          valueInputOption: 'USER_ENTERED',
          resource: {
            values: updateData
          }
        });
        
        console.log("[Tutors] Satisfaction month appended");
      }
      
      const spreadsheetUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${sheetId}`;
      
      return c.json({
        success: true,
        spreadsheetUrl,
        sheetName
      });
    }
  } catch (error) {
    console.error("[Export] Error exporting satisfaction data:");
    console.error("[Export] Error stack:");
    return c.json({
      success: false,
      error: 'Tutor operation failed'
    }, 500);
  }
});

// Helper function to convert column index to letter (0 -> A, 1 -> B, ..., 25 -> Z, 26 -> AA, ...)
function getColumnLetter(index) {
  let letter = '';
  while (index >= 0) {
    letter = String.fromCharCode((index % 26) + 65) + letter;
    index = Math.floor(index / 26) - 1;
  }
  return letter;
}

/**
 * GET /api/tutors/weekly-snapshot/latest
 * 直近の前週スナップショット（先週日曜日のデータ）を全Tutor分返す
 * クエリパラメータ:
 *   ?year_month=2025/5  (省略時は現在のJST年月)
 */
app.get('/weekly-snapshot/latest', async (c) => {
  try {
    const ymParam = c.req.query('year_month');

    // JST年月を計算
    const now = new Date();
    const jstOffset = 9 * 60;
    const jstTime = new Date(now.getTime() + (jstOffset + now.getTimezoneOffset()) * 60000);
    const defaultYm = `${jstTime.getFullYear()}/${jstTime.getMonth() + 1}`;
    const yearMonth = ymParam || defaultYm;

    // 先週日曜日の日付を計算（今日が日曜なら今日ではなく7日前の日曜）
    const jstDay = jstTime.getDay(); // 0=Sun
    const daysToLastSun = jstDay === 0 ? 7 : jstDay;
    const lastSunday = new Date(jstTime);
    lastSunday.setDate(jstTime.getDate() - daysToLastSun);
    const lastSundayStr = `${lastSunday.getFullYear()}-${String(lastSunday.getMonth() + 1).padStart(2, '0')}-${String(lastSunday.getDate()).padStart(2, '0')}`;

    // 先週日曜日のスナップショットを取得（なければ直近の過去スナップショット）
    const result = await query(`
      SELECT DISTINCT ON (tutor_notion_name)
        id, snapshot_date, tutor_notion_name, year_month,
        active_student_count, satisfaction_count,
        satisfaction_avg, satisfaction_value, collection_rate, satisfaction_score,
        overall_active_student_count, overall_collection_rate, overall_satisfaction_score
      FROM tutor_weekly_snapshots
      WHERE snapshot_date <= $1
        AND year_month = $2
      ORDER BY tutor_notion_name, snapshot_date DESC
    `, [lastSundayStr, yearMonth]);

    // notion_name -> snapshot のマップ
    const snapshotMap = {};
    result.rows.forEach(row => {
      snapshotMap[row.tutor_notion_name] = {
        snapshot_date:        row.snapshot_date,
        active_student_count: row.active_student_count,
        satisfaction_count:   row.satisfaction_count,
        satisfaction_avg:     row.satisfaction_avg !== null ? parseFloat(row.satisfaction_avg) : null,
        satisfaction_value:   row.satisfaction_value !== null ? parseFloat(row.satisfaction_value) : null,
        collection_rate:      row.collection_rate !== null ? parseFloat(row.collection_rate) : null,
        satisfaction_score:   row.satisfaction_score !== null ? parseFloat(row.satisfaction_score) : null,
        overall_active_student_count: row.overall_active_student_count,
        overall_collection_rate: row.overall_collection_rate !== null ? parseFloat(row.overall_collection_rate) : null,
        overall_satisfaction_score: row.overall_satisfaction_score !== null ? parseFloat(row.overall_satisfaction_score) : null,
      };
    });

    return c.json({
      success: true,
      data: snapshotMap,
      last_sunday: lastSundayStr,
      year_month: yearMonth
    });
  } catch (error) {
    console.error("Error fetching weekly snapshot:");
    return c.json({ success: false, error: 'Tutor operation failed' }, 500);
  }
});

/**
 * POST /api/tutors/weekly-snapshot/trigger
 * 手動でスナップショットを即時取得する（管理者向けデバッグ用）
 */
app.post('/weekly-snapshot/trigger', async (c) => {
  try {
    const result = await weeklyTutorSnapshot();
    return c.json({ success: true, ...result });
  } catch (error) {
    console.error("Error triggering weekly snapshot:");
    return c.json({ success: false, error: 'Tutor operation failed' }, 500);
  }
});

export default app;
