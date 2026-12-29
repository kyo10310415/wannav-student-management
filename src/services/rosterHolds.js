import { createHash } from 'node:crypto';

// Only the first column of the 2026-12-27 review export is authoritative.
// Verify the whole set without publishing student IDs in source control.
const baseline = 'ddb22f31f790bdc8d047ac525fd640f64db5b859e975f6e690a30ef8d2e358dc';

// Use only the employee ID and status columns of the original review export.
export function readTrainingTutors(csv) {
  const [header, ...rows] = csv.trim().split(/\r?\n/);
  const ids = rows.map(line => line.split(',', 3)).filter(cols => cols[2] === '研修中')
    .map(cols => cols[0]).sort();
  if (!header.startsWith('従業員ID,現行ステータス,社内資料ステータス,') || ids.length !== 3 ||
      createHash('sha256').update(ids.join(',')).digest('hex') !==
        '66ed6e4e850dfe909f4327da97603e2ae823a1c80cd7f736deee484bdae23678')
    throw Error('Missing or changed training Tutor list');
  return new Set(ids);
}

export function readStudentHolds(csv) {
  const [header, ...rows] = csv.trim().split(/\r?\n/);
  const ids = rows.map(line => line.split(',', 1)[0]).sort();
  if (header.split(',', 1)[0] !== '学籍番号' || ids.length !== 357 ||
      new Set(ids).size !== ids.length ||
      createHash('sha256').update(ids.join('\n')).digest('hex') !== baseline)
    throw Error('Missing or changed student hold list');
  return new Set(ids);
}
