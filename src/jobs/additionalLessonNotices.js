import { query } from '../db/connection.js';
import { isDiscordReady, sendDiscordMessage } from '../services/discordService.js';
import { fetchStudentBroadcastInfo } from '../services/sheetsService.js';
import { getChatUrls, isBookingUrl } from '../services/bookingNotificationService.js';

const SELECT_PENDING = `
  SELECT a.request_key, p.student_id, tutor.additional_lesson_url
  FROM jsonb_to_recordset($1::jsonb) AS p(request_key text, student_id text)
  JOIN additional_lesson_status a ON a.request_key = p.request_key
  LEFT JOIN students s ON s.student_id = p.student_id
  LEFT JOIN LATERAL (
    SELECT CASE WHEN COUNT(*) = 1 THEN MIN(u.additional_lesson_url) END AS additional_lesson_url
    FROM users u
    WHERE EXISTS (
      SELECT 1 FROM tutors t
      WHERE t.notion_name = s.homeroom_tutor AND LOWER(t.email) = LOWER(u.email)
    )
  ) tutor ON TRUE
  WHERE a.notice_eligible AND a.notice_claimed_at IS NULL
`;

const CLAIM = `
  UPDATE additional_lesson_status SET notice_claimed_at = NOW()
  WHERE request_key = $1 AND notice_eligible AND notice_claimed_at IS NULL
  RETURNING request_key
`;

export async function sendAdditionalLessonNotices(paid, {
  db = query, fetchContacts = fetchStudentBroadcastInfo,
  send = sendDiscordMessage, ready = isDiscordReady
} = {}) {
  const summary = { sent: 0, pending: 0, unconfirmed: 0 };
  if (!paid.length) return summary;
  const { rows } = await db(SELECT_PENDING, [JSON.stringify(paid)]);
  if (!rows.length) return summary;
  if (!ready()) return { ...summary, pending: rows.length };

  const chats = getChatUrls(await fetchContacts());
  for (const row of rows) {
    const url = row.additional_lesson_url?.trim();
    const chat = chats.get(row.student_id);
    if (!chat || !isBookingUrl(url)) {
      summary.pending++;
      continue;
    }
    const mention = chat.mentionId ? `<@${chat.mentionId}>\n\n` : '';
    const content = `${mention}この度は追加レッスンの申し込みありがとうございます！

下記のリンクより追加レッスンのご予約をお取りください！
${url}

今後ともWannaVをよろしくお願いいたします。`;
    if (content.length > 2000) {
      summary.pending++;
      continue;
    }
    const claim = await db(CLAIM, [row.request_key]);
    if (!claim.rows.length) continue;

    // Discord may accept a message before the connection fails. Never resend an ambiguous delivery.
    try {
      const allowedMentions = chat.mentionId ? { parse: [], users: [chat.mentionId] } : { parse: [] };
      const result = await send(chat.chatUrl, { content, allowedMentions });
      if (!result?.success || !result.id) {
        summary.unconfirmed++;
        continue;
      }
      await db(`UPDATE additional_lesson_status SET notice_sent_at = NOW(), notice_message_id = $2
                WHERE request_key = $1`, [row.request_key, result.id]);
      summary.sent++;
    } catch {
      summary.unconfirmed++;
    }
  }
  return summary;
}
