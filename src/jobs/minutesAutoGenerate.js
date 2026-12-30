/**
 * 議事録 自動生成ジョブ
 *
 * 1時間に1回実行。管理画面から任意期間のバックフィルにも利用する。
 * 通常処理対象: 直近7日間（JST）に実施済み報告があり、議事録が存在しない生徒
 *
 * フロー:
 * 1. lessons・lesson_reports から直近7日間の実施済みレッスンを取得
 * 2. 厳格評価済み（version 2以降）の議事録を除外
 * 3. 新規議事録を生成し、旧判定は本文を変えず品質評価だけを順次更新
 */

import { query } from '../db/connection.js';
import { fetchAutoReportTranscript } from '../services/driveService.js';
import { fetchTranscript } from '../services/driveService.js';
import { buildMinutesResult, evaluateLessonQuality } from '../services/minutesService.js';
import { isVerifiedMinutesQualityEvaluation } from '../services/minutesQualityService.js';
import {
  getPreviousMinutesContext,
  resolveMinutesTutor
} from '../services/minutesContextService.js';
import {
  buildLessonContentIndex,
  getLessonContent,
  resolveLessonReference
} from '../services/lessonReferenceService.js';

// JST の今日の日付を YYYY-MM-DD で返す
function getTodayJST() {
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10);
}

// JST の指定日数前の日付を YYYY-MM-DD で返す
function getDateDaysAgoJST(daysAgo) {
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  jst.setUTCDate(jst.getUTCDate() - daysAgo);
  return jst.toISOString().slice(0, 10);
}

let activeRun = null;

export function getMinutesAutoGenerateStatus() {
  return activeRun ? { ...activeRun } : null;
}

export async function minutesAutoGenerate(options = {}) {
  if (activeRun) {
    return {
      success: false,
      busy: true,
      error: '別の議事録生成処理が実行中です',
      activeRun: { ...activeRun }
    };
  }

  const runType = options.runType || 'hourly';
  const startedAt = new Date().toISOString();
  activeRun = { runType, startedAt };

  try {
    return await runMinutesAutoGenerate(options);
  } finally {
    activeRun = null;
  }
}

async function runMinutesAutoGenerate(options) {
  const today = options.endDate || getTodayJST();
  const recentStart = options.startDate || getDateDaysAgoJST(7);
  const includeLegacyQuality = options.includeLegacyQuality !== false;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const logPrefix = options.runType === 'backfill' ? '[MinutesBackfill]' : '[MinutesAutoGen]';

  console.log("[MinutesJob] Job started");

  // ── 1. 直近7日間に実施済み報告がある生徒を取得 ──────────────────────
  // lessons.lesson_date は TIMESTAMP 型。DATE にキャストして比較する
  // lessons.student_id は学籍番号文字列（students.student_id と同じ型）
  const portal = process.env.TUTOR_PORTAL_ENABLED==='true' || process.env.TUTOR_PORTAL_SCHEMA_READY==='true';
  const keyOf = row => row.portal_reservation_id || `${row.student_id}__${row.lesson_date}`;
  let lessonsResult;
  try {
    lessonsResult = await query(
      portal ? `SELECT DISTINCT r.student_id,s.name AS student_name,r.lesson_date::text,r.lesson_number,
              r.pro_curriculum,r.pro_text_number,r.report_origin,raw.auto_evidence_file_id AS report_evidence_file_id,
              r.reservation_id AS portal_reservation_id,r.tutor_id,r.tutor_name,r.lesson_time,
              (SELECT count(*) > 1 FROM public.tutor_portal_slots x
                 WHERE x.student_id=r.student_id AND x.lesson_date=r.lesson_date) AS multiple_slots
         FROM tutor_portal.lesson_reports r
         JOIN public.lesson_reports raw ON raw.id=r.id
         JOIN students s ON s.student_id=r.student_id
        WHERE r.lesson_date BETWEEN $1::date AND $2::date AND r.lesson_result='実施済み'
          AND (r.reservation_id IS NOT NULL OR EXISTS (
            SELECT 1 FROM lessons l WHERE l.student_id=r.student_id AND l.lesson_date::date=r.lesson_date))
        ORDER BY lesson_date DESC,r.student_id` :
      `SELECT DISTINCT
              l.student_id,
              s.name                              AS student_name,
              l.lesson_date::date::text           AS lesson_date,
              lr.lesson_number,
              lr.pro_curriculum,
              lr.pro_text_number,
              to_jsonb(lr)->>'report_origin' AS report_origin,
              to_jsonb(lr)->>'auto_evidence_file_id' AS report_evidence_file_id
         FROM lessons l
         LEFT JOIN students s ON s.student_id = l.student_id
         JOIN lesson_reports lr
           ON lr.student_id = l.student_id
          AND lr.lesson_date = l.lesson_date::date
          AND lr.lesson_result = '実施済み'
        WHERE l.lesson_date::date BETWEEN $1::date AND $2::date
          AND l.student_id IS NOT NULL
          AND l.student_id <> ''
        ORDER BY lesson_date DESC, l.student_id`,
      [recentStart, today]
    );
  } catch (err) {
    console.error("[MinutesJob] Lesson query failed");
    throw new Error('Minutes generation job failed');
  }

  const candidates = lessonsResult.rows;
  if (candidates.length === 0) {
    console.log("[MinutesJob] No completed lessons; skipped");
    return buildSummary({ candidates: 0 });
  }
  console.log("[MinutesJob] Candidates loaded");

  // ── 2. 厳格評価済みの議事録を除外し、旧判定は再評価対象にする ────────
  let existingResult;
  try {
    // 対象の student_id 一覧と日付一覧で絞り込み、後でSetで照合
    const studentIds = [...new Set(candidates.map(c => c.student_id))];
    const dates      = [...new Set(candidates.map(c => c.lesson_date))];
    const sidPlaceholders  = studentIds.map((_, i) => `$${i + 1}`).join(',');
    const datePlaceholders = dates.map((_, i) => `$${studentIds.length + i + 1}`).join(',');
    existingResult = await query(
      `SELECT id, student_id, lesson_date::text, transcript, quality_evaluation
         ${portal ? ',portal_reservation_id FROM public.minutes' : 'FROM minutes'}
        WHERE student_id IN (${sidPlaceholders})
          AND lesson_date::text IN (${datePlaceholders})`,
      [...studentIds, ...dates]
    );
  } catch (err) {
    console.error("[MinutesJob] Existing minutes query failed");
    throw new Error('Minutes generation job failed');
  }

  const existingByKey = new Map(
    existingResult.rows.map(row => [keyOf(row), row])
  );
  const verifiedSet = new Set(
    existingResult.rows
      .filter(row => isVerifiedMinutesQualityEvaluation(row.quality_evaluation))
       .map(keyOf)
  );
  const newTargets = candidates.filter(
    candidate => !existingByKey.has(keyOf(candidate))
  );
  const legacyTargets = candidates
    .filter(candidate => {
      const key = keyOf(candidate);
      return existingByKey.has(key) && !verifiedSet.has(key);
    })
    .sort((left, right) => left.lesson_date.localeCompare(right.lesson_date));
  // 新規議事録を優先し、旧判定の再評価はAPI負荷を抑えて1時間あたり20件に制限する。
  const qualityTargets = includeLegacyQuality ? legacyTargets.slice(0, 20) : [];
  const targets = [...newTargets, ...qualityTargets];

  if (targets.length === 0) {
    console.log("[MinutesJob] All minutes already generated; skipped");
    return buildSummary({ candidates: candidates.length });
  }
  console.log(
    "[MinutesJob] Targets prepared"
  );

  // ── 3. テンプレート取得（id=1 固定、なければデフォルト） ────────────
  let template = { id: 1, template_text: '{{summary}}\n\n{{notes}}' };
  try {
    const tmplRes = await query('SELECT * FROM minutes_templates WHERE id = 1');
    if (tmplRes.rows.length > 0) template = tmplRes.rows[0];
  } catch (err) {
    console.warn("[MinutesAutoGen] Could not fetch template, using default:");
  }

  // ── 4. lesson_contents を全件取得しておく（番号→内容のMap） ─────────
  let lessonContentsIndex = new Map();
  try {
    const lcRes = await query('SELECT lesson_number, title, content FROM lesson_contents ORDER BY lesson_number ASC');
    lessonContentsIndex = buildLessonContentIndex(lcRes.rows);
  } catch (err) {
    console.warn("[MinutesAutoGen] Could not fetch lesson_contents:");
  }

  // ── 5. 各生徒について生成 ────────────────────────────────────────────
  let successCount = 0;
  let generatedCount = 0;
  let qualityUpdatedCount = 0;
  let qualityPendingCount = 0;
  let skipCount    = 0;
  let errorCount   = 0;
  let processedCount = 0;

  for (const target of targets) {
    const {
      student_id,
      student_name,
      lesson_date,
      lesson_number,
      pro_curriculum,
      pro_text_number, report_origin, report_evidence_file_id
    } = target;
    const tag = `[MinutesAutoGen][${student_id}][${lesson_date}]`;

    try {
      const existingMinute = existingByKey.get(keyOf(target));
      const bySlot = !!target.portal_reservation_id;
      const readTranscript = () => {
        if (bySlot) return fetchAutoReportTranscript(student_id,lesson_date,{},target.multiple_slots ? target.lesson_time : null);
        return report_origin === 'auto' ? fetchAutoReportTranscript(student_id,lesson_date) : fetchTranscript(student_id,lesson_date);
      };
      if (existingMinute && !isVerifiedMinutesQualityEvaluation(existingMinute.quality_evaluation)) {
        let transcript = existingMinute.transcript;
        if (!transcript) {
          const driveResult = await readTranscript();
          transcript = driveResult?.transcript || '';
        }
        if (!transcript) {
          console.log("[MinutesJob] Transcript unavailable for re-evaluation; skipped");
          skipCount++;
          continue;
        }

        const previousMinutesContext = await getPreviousMinutesContext(student_id, lesson_date);
        const qualityEvaluation = await evaluateLessonQuality(
          transcript,
          previousMinutesContext
        );
        await query(
          `UPDATE minutes
              SET quality_evaluation = $1,
                  updated_at = NOW()
            WHERE id = $2`,
          [JSON.stringify(qualityEvaluation), existingMinute.id]
        );
        console.log("[MinutesJob] Legacy quality evaluation upgraded");
        successCount++;
        qualityUpdatedCount++;
        continue;
      }

      const lessonReference = resolveLessonReference({
        lesson_number,
        pro_curriculum,
        pro_text_number
      });
      if (!lessonReference && report_origin !== 'auto') {
        console.warn("[MinutesJob] Lesson reference unresolved; skipped");
        skipCount++;
        continue;
      }

      // Drive から文字起こし取得
      const driveResult = await readTranscript();
      if (!driveResult || !driveResult.transcript || (report_origin === 'auto' && driveResult.fileId !== report_evidence_file_id)) {
        console.log("[MinutesJob] Transcript unavailable; skipped");
        skipCount++;
        continue;
      }

      const todayRow = getLessonContent(lessonContentsIndex, lessonReference?.lessonKey);
      const nextRow = getLessonContent(lessonContentsIndex, lessonReference?.nextLessonKey);
      const todayContent = todayRow ? `${todayRow.title}\n${todayRow.content}`.trim() : '';
      const nextContent = nextRow ? `${nextRow.title}\n${nextRow.content}`.trim() : '';

      console.log("[MinutesJob] Lesson content prepared");

      const [previousMinutesContext, resolvedTutor] = await Promise.all([
        getPreviousMinutesContext(student_id, lesson_date),
        bySlot ? { tutorName:target.tutor_name,tutorEmployeeId:target.tutor_id } : resolveMinutesTutor(student_id, lesson_date)
      ]);
      const { generatedText, qualityEvaluation, qualityEvaluationError } = await buildMinutesResult({
        templateText: template.template_text,
        studentName:  student_name || student_id,
        studentId:    student_id,
        lessonDate:   lesson_date,
        lessonNumber: lessonReference?.lessonKey ?? null,
        lessonLabel:  lessonReference?.lessonLabel,
        todayContent,
        nextContent,
        transcript:   driveResult.transcript,
        previousMinutesContext,
      });

      // Keep legacy day rows and reservation rows independent, including concurrent retries.
      await query(
        `INSERT INTO ${portal?'public.minutes':'minutes'}
            (student_id, student_name, lesson_date, lesson_number,${bySlot?' portal_reservation_id,':''}
             drive_file_id, drive_file_name, transcript, generated_text,
             template_id, tutor_name, tutor_employee_id, quality_evaluation, created_at, updated_at)
         VALUES ($1,$2,$3,$4,${bySlot?'$13,':''}$5,$6,$7,$8,$9,$10,$11,$12,NOW(),NOW())
         ON CONFLICT ${bySlot?'(portal_reservation_id)':portal?'(student_id, lesson_date) WHERE portal_reservation_id IS NULL':'(student_id, lesson_date)'}
         DO UPDATE SET
             student_name    = EXCLUDED.student_name,
             lesson_number   = EXCLUDED.lesson_number,
             drive_file_id   = EXCLUDED.drive_file_id,
             drive_file_name = EXCLUDED.drive_file_name,
             transcript      = EXCLUDED.transcript,
             generated_text  = EXCLUDED.generated_text,
             template_id     = EXCLUDED.template_id,
             tutor_name      = EXCLUDED.tutor_name,
             tutor_employee_id = EXCLUDED.tutor_employee_id,
             quality_evaluation = EXCLUDED.quality_evaluation,
             updated_at      = NOW()`,
        [
          student_id,
          student_name || student_id,
          lesson_date,
          lessonReference?.lessonKey ?? null,
          driveResult.fileId,
          driveResult.fileName,
          driveResult.transcript,
          generatedText,
          template.id,
          resolvedTutor.tutorName,
          resolvedTutor.tutorEmployeeId,
          qualityEvaluation ? JSON.stringify(qualityEvaluation) : null,
          ...(bySlot?[target.portal_reservation_id]:[]),
        ]
      );

      if (qualityEvaluationError) {
        console.warn("[MinutesJob] Minutes generated; quality evaluation pending retry");
        qualityPendingCount++;
      } else {
        console.log("[MinutesJob] Minutes generated");
      }
      successCount++;
      generatedCount++;
    } catch (err) {
      console.error("[MinutesJob] Target processing failed");
      errorCount++;
    } finally {
      processedCount++;
      onProgress?.({
        processed: processedCount,
        total: targets.length,
        generated: generatedCount,
        qualityUpdated: qualityUpdatedCount,
        qualityPending: qualityPendingCount,
        skipped: skipCount,
        errors: errorCount
      });
    }
  }

  console.log(
    "[MinutesJob] Job completed"
  );

  return buildSummary({
    candidates: candidates.length,
    targets: targets.length,
    success: successCount,
    generated: generatedCount,
    qualityUpdated: qualityUpdatedCount,
    qualityPending: qualityPendingCount,
    skipped: skipCount,
    errors: errorCount
  });
}

function buildSummary(values = {}) {
  return {
    success: true,
    candidates: values.candidates || 0,
    targets: values.targets || 0,
    processed: values.targets || 0,
    generated: values.generated || 0,
    qualityUpdated: values.qualityUpdated || 0,
    qualityPending: values.qualityPending || 0,
    skipped: values.skipped || 0,
    errors: values.errors || 0
  };
}
