const SELECT_RECIPIENTS = `
  WITH reservation_counts AS (
    SELECT student_id, COUNT(*)::int AS reservation_count
    FROM lessons
    WHERE lesson_date >= $1::date AND lesson_date < $2::date
    GROUP BY student_id
  )
  SELECT s.student_id, s.name, s.contract_plan, s.homeroom_tutor,
         booking_user.booking_user_id, booking_user.funnel_regular_booking_url,
         booking_user.funnel_pro_booking_url,
         COALESCE(reservations.reservation_count, 0) AS reservation_count
  FROM students s
  LEFT JOIN reservation_counts reservations ON reservations.student_id = s.student_id
  LEFT JOIN LATERAL (
    SELECT CASE WHEN COUNT(*) = 1 THEN MIN(u.id) END AS booking_user_id,
           MIN(u.funnel_regular_booking_url) AS funnel_regular_booking_url,
           MIN(u.funnel_pro_booking_url) AS funnel_pro_booking_url
    FROM users u
    WHERE EXISTS (
      SELECT 1 FROM tutors t
      WHERE t.notion_name = s.homeroom_tutor AND LOWER(t.email) = LOWER(u.email)
    )
  ) booking_user ON TRUE
  WHERE s.status = 'アクティブ'
    AND BTRIM(s.contract_plan, ' 　' || CHR(9) || CHR(10) || CHR(13))
        NOT IN ('', '永久会員', 'エントリープラン', '在籍プラン')
    AND (NOT $3::boolean OR NOT EXISTS (
      SELECT 1 FROM handover_assignments ha
      WHERE ha.student_id = s.student_id
        AND BTRIM(ha.handover_tutor_name, ' 　' || CHR(9) || CHR(10) || CHR(13)) <> ''
    ))
    AND ($1::date IS NULL OR COALESCE(reservations.reservation_count, 0) < 2)
`;

export async function getBookingNotificationStudents(db, month, { excludeHandovers }) {
  const { rows } = await db(SELECT_RECIPIENTS, [
    month?.startDate ?? null, month?.endDate ?? null, excludeHandovers
  ]);
  return rows;
}

export function getBookingMonth(year, month, offset) {
  const target = new Date(Date.UTC(year, month - 1 + offset, 1));
  const following = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 1));
  return {
    startDate: target.toISOString().slice(0, 10),
    endDate: following.toISOString().slice(0, 10),
    label: `${target.getUTCMonth() + 1}月`,
    followingLabel: `${following.getUTCMonth() + 1}月`
  };
}

export function getDiscordMentionId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return /^[1-9]\d{16,19}$/.test(id) ? id : null;
}

const DISCORD_CHAT_URL = /^https:\/\/(?:(?:www|canary|ptb)\.)?discord(?:app)?\.com\/channels\/\d+\/(\d+)(?:\/\d+)?\/?(?:[?#].*)?$/i;

export function isBookingUrl(url) {
  if (!/^https:\/\/[^\s<>]+$/i.test(url)) return false;
  try {
    const parsed = new URL(url);
    return !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function getChatUrls(contacts) {
  const chats = new Map();
  for (const { studentId, chatUrl, discordId } of contacts) {
    const channelId = chatUrl?.match(DISCORD_CHAT_URL)?.[1];
    if (!channelId) continue;
    const mentionId = getDiscordMentionId(discordId);
    if (!chats.has(studentId)) {
      chats.set(studentId, { channelId, chatUrl, mentionId });
    } else if (chats.get(studentId)?.channelId !== channelId) {
      chats.set(studentId, null);
    } else if (chats.get(studentId).mentionId !== mentionId) {
      chats.get(studentId).mentionId = null;
    }
  }
  return chats;
}
