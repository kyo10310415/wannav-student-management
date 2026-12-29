// Offline export. Never modify an existing DB or overwrite an earlier snapshot.
import {readFile,writeFile} from 'node:fs/promises';
import {readStudentHolds} from '../src/services/rosterHolds.js';
import {readCutover,stageRoster} from '../src/services/rosterCutover.js';

async function main([snapshot,output],env) {
  const baseline=readStudentHolds(await readFile(env.ROSTER_STUDENT_HOLDS_CSV,'utf8'));
  const decisions=await readCutover(env,baseline);
  if (!decisions) throw Error('Missing decisions');
  const {students,customers,links}=JSON.parse(await readFile(snapshot,'utf8'));
  if(!Array.isArray(links)) throw Error('Missing link history');
  const current=students.map(row=>({...row,start_month:row.lesson_start_date?.slice(0,10)??null}));
  const result=stageRoster(current,{customers,origin:env.ROSTER_CUSTOMER_ORIGIN},decisions,links);
  await writeFile(output,JSON.stringify(result),{mode:0o600,flag:'wx'});
  console.log(JSON.stringify({students:result.rows.length,archived:result.archived.length,links:result.links.length}));
}
main(process.argv.slice(2),process.env).catch(()=>{
  console.error('Cannot stage this roster. Verify the review, identity, sources and output path.');
  process.exitCode=1;
});
