import { customerUrl } from './internalRoster.js';

// Keep the legacy response key for existing clients. Never persist a generated
// customer URL in students or turn a Notion page ID into a customer ID.
export async function studentProfileLinks(rows, db, env = process.env) {
  if (env.ROSTER_DIRECT_SYNC !== 'true' || !rows.length) return rows;
  const ids = [...new Set(rows.map(r => r.student_id).filter(Boolean))];
  const links = new Map();
  if (ids.length) {
    const result = await db(`SELECT student_id, customer_id FROM roster_student_links
      WHERE review_reason IS NULL AND customer_id IS NOT NULL AND student_id = ANY($1::text[])`, [ids]);
    for (const row of result.rows) {
      links.set(row.student_id, customerUrl(env.ROSTER_CUSTOMER_ORIGIN, row.customer_id));
    }
  }
  return rows.map(row => ({
    ...row, customer_link_mode: true, notion_url: links.get(row.student_id) || null
  }));
}
