import { query } from '../db/connection.js';
import { fetchLessonCompletionStatus } from '../services/cacheService.js';
import axios from 'axios';
import { unsubmittedSlots } from '../services/portalReminders.js';

/**
 * Normalize student ID for comparison
 */
function normalizeStudentId(id) {
  if (!id) return '';
  return id.toString()
    .trim()
    .replace(/[\s　]/g, '')
    .replace(/－/g, '-')
    .toUpperCase();
}

/**
 * Send lesson report reminder to Discord
 */
async function sendLessonReportReminder() {
  try {
    console.log('[Lesson Report Reminder] Starting job...');
    
    const portal = process.env.TUTOR_PORTAL_ENABLED === 'true';
    if (!portal && process.env.TUTOR_PORTAL_SCHEMA_READY === 'true') return;
    const progressSpreadsheetId = process.env.PROGRESS_SPREADSHEET_ID;
    
    if (!portal && !progressSpreadsheetId) {
      console.error('[Lesson Report Reminder] PROGRESS_SPREADSHEET_ID not configured');
      return;
    }
    
    // Calculate yesterday's date in JST
    const now = new Date();
    const jstOffset = 9 * 60; // JST is UTC+9
    const jstNow = new Date(now.getTime() + jstOffset * 60 * 1000);
    
    // Get yesterday
    const yesterday = new Date(jstNow);
    yesterday.setDate(yesterday.getDate() - 1);
    
    const year = yesterday.getFullYear();
    const month = String(yesterday.getMonth() + 1).padStart(2, '0');
    const day = String(yesterday.getDate()).padStart(2, '0');
    const yesterdayStr = `${year}-${month}-${day}`;
    
    console.log(`[Lesson Report Reminder] Checking lessons for ${yesterdayStr}`);
    
    // Fetch lesson completion data from spreadsheet
    const lessonCompletionMap = portal ? null : await fetchLessonCompletionStatus(progressSpreadsheetId);
    
    // Get all lessons scheduled for yesterday
    const lessonsResult = portal
      ? { rows: await unsubmittedSlots(yesterdayStr,query) }
      : await query(`
      SELECT 
        l.id,
        l.student_id,
        l.lesson_date,
        l.lesson_time,
        s.name as student_name,
        s.homeroom_tutor,
        t.tutor_name,
        t.team,
        t.email as tutor_email
      FROM lessons l
      JOIN students s ON l.student_id = s.student_id
      LEFT JOIN tutors t ON s.homeroom_tutor = t.notion_name
      WHERE l.lesson_date = $1
      ORDER BY l.lesson_time
    `, [yesterdayStr]);
    
    const lessons = lessonsResult.rows;
    
    console.log(`[Lesson Report Reminder] Found ${lessons.length} lessons for ${yesterdayStr}`);
    
    if (lessons.length === 0) {
      console.log('[Lesson Report Reminder] No lessons found for yesterday');
      return;
    }
    
    // Get all users with Discord settings
    const usersResult = await query(`
      SELECT 
        u.id,
        u.email,
        u.discord_webhook_url,
        u.discord_user_id,
        t.tutor_name,
        t.team
      FROM users u
      LEFT JOIN tutors t ON LOWER(u.email) = LOWER(t.email)
      WHERE u.discord_webhook_url IS NOT NULL
    `);
    
    const usersByEmail = {};
    const usersByTeam = {};
    
    usersResult.rows.forEach(user => {
      if (user.email) {
        usersByEmail[user.email.toLowerCase()] = user;
      }
      if (user.team) {
        if (!usersByTeam[user.team]) {
          usersByTeam[user.team] = [];
        }
        usersByTeam[user.team].push(user);
      }
    });
    
    console.log(`[Lesson Report Reminder] Found ${usersResult.rows.length} users with Discord settings`);
    
    // Get all leaders by team
    const leadersResult = await query(`
      SELECT 
        u.id,
        u.email,
        u.discord_webhook_url,
        u.discord_user_id,
        t.tutor_name,
        t.team
      FROM users u
      LEFT JOIN tutors t ON LOWER(u.email) = LOWER(t.email)
      WHERE u.role IN ('admin', 'leader')
        AND u.discord_webhook_url IS NOT NULL
    `);
    
    const leadersByTeam = {};
    
    leadersResult.rows.forEach(leader => {
      if (leader.team) {
        if (!leadersByTeam[leader.team]) {
          leadersByTeam[leader.team] = [];
        }
        leadersByTeam[leader.team].push(leader);
      }
    });
    
    console.log(`[Lesson Report Reminder] Found ${leadersResult.rows.length} leaders with Discord settings`);
    
    // Check each lesson
    let remindersSent = 0;
    
    for (const lesson of lessons) {
      const normalizedId = normalizeStudentId(lesson.student_id);
      
      let hasReport = false;
      let needsLessonReference = false;
      
      if (!portal) {
        try {
          const dbReportResult = await query(
            `SELECT id,lesson_number,to_jsonb(lesson_reports)->>'report_origin' AS report_origin FROM lesson_reports
             WHERE student_id = $1 AND lesson_date = $2
             LIMIT 1`,
            [lesson.student_id, yesterdayStr]
          );

          if (dbReportResult.rows.length > 0) {
            const saved = dbReportResult.rows[0];
            needsLessonReference = saved.report_origin === 'auto' && saved.lesson_number === '未確認';
            lesson.needs_lesson_reference = needsLessonReference;
            hasReport = true;
            console.log('[Lesson Report Reminder] Report found in database');
          }
        } catch (dbError) {
          console.error(`[Lesson Report Reminder] Database check error:`);
        }

        // PRIORITY 2: If not in database, check SPREADSHEET (fallback)
        if (!hasReport) {
          for (let dayOffset = 0; dayOffset <= 2; dayOffset++) {
            const checkDate = new Date(yesterdayStr);
            checkDate.setDate(checkDate.getDate() + dayOffset);

            const checkYear = checkDate.getFullYear();
            const checkMonth = String(checkDate.getMonth() + 1).padStart(2, '0');
            const checkDay = String(checkDate.getDate()).padStart(2, '0');
            const checkDateStr = `${checkYear}-${checkMonth}-${checkDay}`;

            const key = `${normalizedId}_${checkDateStr}`;
            const completionData = lessonCompletionMap.get(key);

            if (completionData) {
              hasReport = true;
              console.log('[Lesson Report Reminder] Report found in spreadsheet');
              break;
            }
          }
        }

      }
      // If NO report exists in EITHER source, send reminder
      if (!hasReport || needsLessonReference) {
        console.log('[Lesson Report Reminder] Report missing, sending reminder');
        
        // Get tutor user
        const tutorUser = lesson.tutor_email ? usersByEmail[lesson.tutor_email.toLowerCase()] : null;
        
        if (tutorUser && tutorUser.discord_webhook_url) {
          // Send to tutor
          await sendDiscordReminder(
            tutorUser.discord_webhook_url,
            tutorUser.discord_user_id,
            lesson,
            'tutor'
          );
          remindersSent++;
          
          // Also send to team leaders
          const teamLeaders = leadersByTeam[lesson.team] || [];
          
          for (const leader of teamLeaders) {
            // Don't send duplicate if leader is also the tutor
            if (leader.email?.toLowerCase() !== lesson.tutor_email?.toLowerCase()) {
              await sendDiscordReminder(
                leader.discord_webhook_url,
                leader.discord_user_id,
                lesson,
                'leader'
              );
              remindersSent++;
            }
          }
        } else {
          console.warn('[Lesson Report Reminder] No Discord settings found for tutor');
        }
        
        // Small delay to avoid rate limiting
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    
    console.log(`[Lesson Report Reminder] Job completed. Sent ${remindersSent} reminders.`);
    
  } catch (error) {
    console.error('[Lesson Report Reminder] Error:');
  }
}

/**
 * Format date to Japanese format (YYYY/M/D)
 */
function formatDate(dateStr) {
  if (!dateStr) return '-';
  
  // Handle both YYYY-MM-DD and ISO format
  const date = new Date(dateStr);
  const year = date.getFullYear();
  const month = date.getMonth() + 1; // 0-indexed
  const day = date.getDate();
  
  return `${year}/${month}/${day}`;
}

/**
 * Send Discord reminder message
 */
async function sendDiscordReminder(webhookUrl, userId, lesson, recipientType) {
  try {
    const mention = userId ? `<@${userId}>` : '';
    const roleLabel = recipientType === 'leader' ? '【チームリーダー通知】' : '';
    
    // Format date to YYYY/M/D
    const formattedDate = formatDate(lesson.lesson_date);
    
    const embed = {
      title: `${roleLabel}${lesson.needs_lesson_reference ? 'レッスン番号の確認依頼' : 'レッスン報告未提出のお知らせ'}`,
      description: lesson.needs_lesson_reference ? '実施済みの自動報告は登録されています。今回使用した教材・レッスン番号を確認し、手動報告で確定してください。' : 'レッスン報告が提出されていないようです。提出をお願いします！',
      color: 0xFF6B6B, // Red color
      fields: [
        {
          name: '📅 レッスン日',
          value: formattedDate,
          inline: true
        },
        {
          name: '🕐 レッスン時間',
          value: lesson.lesson_time || '-',
          inline: true
        },
        {
          name: '👤 生徒名',
          value: lesson.student_name,
          inline: true
        },
        {
          name: '🆔 学籍番号',
          value: lesson.student_id,
          inline: true
        },
        {
          name: '👨‍🏫 担任Tutor',
          value: lesson.tutor_name || lesson.homeroom_tutor || '-',
          inline: true
        },
        {
          name: '🏢 チーム',
          value: lesson.team || '-',
          inline: true
        }
      ],
      footer: {
        text: process.env.TUTOR_PORTAL_ENABLED==='true' ? 'Tutorポータルから提出してください' : 'レッスン報告フォームから提出してください'
      },
      timestamp: new Date().toISOString()
    };
    
    if (process.env.TUTOR_PORTAL_ENABLED==='true') embed.url=process.env.TUTOR_PORTAL_URL;
    // IMPORTANT: Mentions must be in content, not in embed description
    const payload = {
      content: mention, // Mention goes here, not in embed
      embeds: [embed]
    };
    
    await axios.post(webhookUrl, payload);
    
    console.log('[Lesson Report Reminder] Reminder sent');
    
  } catch (error) {
    console.error(`[Lesson Report Reminder] Failed to send Discord message:`);
  }
}

export default sendLessonReportReminder;
