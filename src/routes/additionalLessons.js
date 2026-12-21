import { Hono } from 'hono';
import { query } from '../db/connection.js';
import { syncAdditionalLessons } from '../services/additionalLessons.js';

const app = new Hono();

app.get('/', async c => {
  c.header('Cache-Control', 'no-store');
  try {
    const { items, warning } = await syncAdditionalLessons();
    return c.json({ items, warning });
  } catch {
    return c.json({ error: '追加レッスンを取得できません。シートの共有設定・列構成とDBの設定をご確認ください。' }, 503);
  }
});

app.patch('/:key/:field/:value', async c => {
  const { key, field, value } = c.req.param();
  if (!/^[a-f0-9]{64}$/.test(key) || !['booked', 'completed'].includes(field) || !['true','false'].includes(value)) {
    return c.json({ error: '変更内容が不正です' }, 400);
  }
  try {
    const result = await query(
      `UPDATE additional_lesson_status SET ${field} = $1 WHERE request_key = $2`, [value === 'true', key]);
    if (!result.rowCount) return c.json({ error: '申込が見つかりません' }, 404);
    return c.json({ success: true });
  } catch {
    return c.json({ error: '保存できませんでした' }, 503);
  }
});

export default app;
