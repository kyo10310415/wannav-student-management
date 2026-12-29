import { readFile, writeFile } from 'node:fs/promises';
import { readStudentHolds } from '../src/services/rosterHolds.js';
import { readCutover } from '../src/services/rosterCutover.js';
import { aliasPolicySQL } from '../src/db/roster-alias-policy.js';

try {
  const env = process.env;
  const students = readStudentHolds(await readFile(env.ROSTER_STUDENT_HOLDS_CSV,'utf8'));
  const decisions = await readCutover(env, students);
  await writeFile(process.argv[2], aliasPolicySQL(decisions), {flag:'wx', mode:0o600});
} catch {
  console.error('Check the approved roster, digest and unused output path.');
  process.exitCode = 1;
}
