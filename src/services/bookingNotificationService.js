function selectRecipients(byMonth) {
  const route = byMonth ? `
    LEFT JOIN LATERAL (
      SELECT r.tutor_name, r.user_id, r.effective_month, r.notion_name
      FROM booking_handover_routes r
      WHERE r.student_id = s.student_id AND r.effective_month <= $1::date
      ORDER BY r.effective_month DESC LIMIT 1
    ) destination ON TRUE` : '';
  const userMatch = `EXISTS (
      SELECT 1 FROM tutors t
      WHERE t.notion_name = s.homeroom_tutor AND LOWER(t.email) = LOWER(u.email)
    )`;
  // A missing or disabled recipient must not fall back to the previous Tutor.
  const account = byMonth ? `CASE WHEN destination.effective_month IS NOT NULL THEN
      u.id = destination.user_id AND (destination.effective_month = $1::date OR
        destination.notion_name = s.homeroom_tutor)
    ELSE ${userMatch} END` : userMatch;
  return `
  WITH reservation_counts AS (
    SELECT student_id, COUNT(*)::int AS reservation_count
    FROM lessons
    WHERE lesson_date >= $1::date AND lesson_date < $2::date
    GROUP BY student_id
  )
  SELECT s.student_id, s.name, s.contract_plan,
         ${byMonth ? 'COALESCE(destination.tutor_name, s.homeroom_tutor)' : 's.homeroom_tutor'} AS homeroom_tutor,
         booking_user.booking_user_id, booking_user.funnel_regular_booking_url,
         booking_user.funnel_pro_booking_url,
         COALESCE(reservations.reservation_count, 0) AS reservation_count
  FROM students s
  ${route}
  LEFT JOIN reservation_counts reservations ON reservations.student_id = s.student_id
  LEFT JOIN LATERAL (
    SELECT CASE WHEN COUNT(*) = 1 THEN MIN(u.id) END AS booking_user_id,
           MIN(u.funnel_regular_booking_url) AS funnel_regular_booking_url,
           MIN(u.funnel_pro_booking_url) AS funnel_pro_booking_url
    FROM users u
    WHERE ${account}
  ) booking_user ON TRUE
  WHERE s.status = 'アクティブ'
    AND BTRIM(s.contract_plan, ' 　' || CHR(9) || CHR(10) || CHR(13))
        NOT IN ('', '永久会員', 'エントリープラン', '在籍プラン')
    AND (NOT $3::boolean OR NOT EXISTS (
      SELECT 1 FROM handover_assignments ha
      WHERE ha.student_id = s.student_id
        AND BTRIM(ha.handover_tutor_name, ' 　' || CHR(9) || CHR(10) || CHR(13)) <> ''
    ))
    ${byMonth ? 'AND (NOT $3::boolean OR destination.effective_month IS DISTINCT FROM $1::date)' : ''}
    AND ($2::date IS NULL OR COALESCE(reservations.reservation_count, 0) < 2)
`;
}

// A manual hold survives timetable resets, roster updates and URL registration.
export function notificationHolds() {
  let ids;
  try {
    ids = JSON.parse(process.env.BOOKING_NOTIFICATION_HOLDS);
  } catch {
    throw Error('Missing or invalid BOOKING_NOTIFICATION_HOLDS');
  }
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(id))) {
    throw Error('Invalid BOOKING_NOTIFICATION_HOLDS');
  }
  return new Set(ids);
}

export async function getBookingNotificationStudents(db, month, { excludeHandovers, targetMonth = month }) {
  const byMonth = process.env.BOOKING_HANDOVER_BY_MONTH === 'true';
  const holds = byMonth ? notificationHolds() : null;
  if (byMonth && !targetMonth?.startDate) throw Error('Target month required for handover routing');
  const { rows } = await db(selectRecipients(byMonth), [
    (byMonth ? targetMonth : month)?.startDate ?? null, month?.endDate ?? null, excludeHandovers
  ]);
  return holds ? rows.filter(row => !holds.has(row.student_id.trim().toUpperCase())) : rows;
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
  const owners = new Map();
  const blocked = new Set();
  function register(key, studentId) {
    if (!owners.has(key)) owners.set(key, studentId);
    else if (owners.get(key) !== studentId) {
      blocked.add(owners.get(key));
      blocked.add(studentId);
    }
  }
  for (const { studentId, chatUrl, discordId } of contacts) {
    if (!studentId) continue;
    const mentionId = getDiscordMentionId(discordId);
    if (mentionId) register('user:' + mentionId, studentId);
    const channelId = chatUrl?.match(DISCORD_CHAT_URL)?.[1];
    if (!channelId) continue;
    register('channel:' + channelId, studentId);
    if (!chats.has(studentId)) {
      chats.set(studentId, { channelId, chatUrl, mentionId });
    } else if (chats.get(studentId)?.channelId !== channelId) {
      chats.set(studentId, null);
    } else if (chats.get(studentId).mentionId !== mentionId) {
      blocked.add(studentId);
    }
  }
  for (const studentId of blocked) chats.set(studentId, null);
  return chats;
}
