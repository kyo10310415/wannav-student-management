// Offline only. The signed-off manifest stays with the operator, outside Git.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { readStudentHolds, readTrainingTutors } from '../src/services/rosterHolds.js';
import { notificationHolds } from '../src/services/bookingNotificationService.js';

async function check(file) {
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  const read = async key => {
    const { path, sha256 } = manifest[key];
    const bytes = await readFile(resolve(dirname(file), path));
    if (createHash('sha256').update(bytes).digest('hex') !== sha256)
      throw Error('Changed file');
    return bytes.toString('utf8').replace(/^\uFEFF/, '');
  };
  const students = readStudentHolds(await read('students'));
  const training = readTrainingTutors(await read('training'));
  const lessons = JSON.parse(await read('lessons'));
  const transfers = JSON.parse(await read('transfers'));
  const ids = [...notificationHolds()].sort();
  const digest = createHash('sha256').update(JSON.stringify(ids)).digest('hex');
  if (ids.length !== 2 || digest !== manifest.holds ||
      transfers.length !== 7 || new Set(transfers.map(t => t.student_id)).size !== 7 ||
      transfers.some(t => t.month !== '2027-01' || !t.employee_id || !t.to || !t.page) ||
      new Set(lessons.map(x => x.event)).size !== lessons.length ||
      lessons.some(x => !x.event || !x.from || !x.employee || !x.date || !x.time ||
        [!!x.to, x.reminderOnly === true, x.hold === true].filter(Boolean).length !== 1))
    throw Error('Unexpected migration inputs');
  const corrected = lessons.filter(x => x.to).length;
  const reminders = lessons.filter(x => x.reminderOnly).length;
  if (manifest.version !== 2 || corrected !== 5 || reminders !== 29 || lessons.length !== 35)
    throw Error('Missing reviewed lessons');
  console.log(JSON.stringify({ students:students.size, training:training.size,
    holds:ids.length, transfers:transfers.length, corrected, reminders, heldLessons:lessons.length-corrected-reminders }));
}

check(process.argv[2]).catch(() => {
  console.error('Cutover inputs are missing, changed or invalid. Do not enable sync.');
  process.exitCode = 1;
});
