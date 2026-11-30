import { getSheets } from './sheetsService.js';

const labelToField = new Map([
  ['満足度', 'satisfactionValue'],
  ['回収率', 'lessonCollectionRate'],
  ['満足度スコア', 'lessonSatisfactionScore']
]);
let cached;

function asMonth(value) {
  if (typeof value === 'number') {
    const date = new Date(Date.UTC(1899, 11, 30) + value * 86400000);
    return `${date.getUTCFullYear()}/${date.getUTCMonth() + 1}`;
  }
  const match = String(value ?? '').match(/^(\d{4})[/-](\d{1,2})(?:[/-]\d{1,2})?$/);
  return match ? `${match[1]}/${Number(match[2])}` : null;
}

export function readArchivedTutorMetrics(rows, year, month) {
  const column = rows[0]?.findIndex((value, index) => index >= 2 && asMonth(value) === `${year}/${month}`);
  if (!(column >= 2)) return {};
  const byName = Object.create(null);
  let name;
  for (const row of rows.slice(1)) {
    if (row[0]) name = String(row[0]).trim();
    const field = labelToField.get(row[1]);
    const value = row[column];
    if (name && field && typeof value === 'number' && Number.isFinite(value)) {
      (byName[name] ??= {})[field] = value;
    }
  }
  return byName;
}

export async function getArchivedTutorMetrics(year, month) {
  try {
    if (!cached || cached.expiresAt <= Date.now()) {
      const request = getSheets().spreadsheets.values.get({
        spreadsheetId: process.env.TUTOR_SATISFACTION_SHEET_ID || '1qlvFeFXYaA4Ul6R93qa7CiT4fdJHbrppUiI1tNl7bxg',
        range: "'月次スナップショット（レッスン実施考慮）'!A1:BH250",
        valueRenderOption: 'UNFORMATTED_VALUE'
      }).then(result => result.data.values || []);
      const entry = { request, expiresAt: Date.now() + 300000 };
      cached = entry;
      request.catch(() => { if (cached === entry) cached = null; });
    }
    return readArchivedTutorMetrics(await cached.request, year, month);
  } catch {
    console.warn('[Tutor Snapshot] Archived sheet unavailable');
    return {};
  }
}
