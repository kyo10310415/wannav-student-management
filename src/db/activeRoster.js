// Only WannaV pool connections resolve these views. Other applications keep public.*.
export async function createActiveRoster(db, archived) {
  const ids = archived.map(r => r.student_id);
  if (ids.length !== 2 || new Set(ids).size !== 2 || ids.some(id => !/^[A-Z0-9-]{1,50}$/.test(id)))
    throw Error('Invalid reviewed aliases');
  const hidden = ids.map(id => "'" + id + "'").join(',');
  const tables = await db(`SELECT table_name, data_type FROM information_schema.columns
    WHERE table_schema='public' AND column_name='student_id'
      AND table_name IN (SELECT tablename FROM pg_tables WHERE schemaname='public')`);
  await db('CREATE SCHEMA wannav_active');
  for (const {table_name:table, data_type:type} of tables.rows) {
    if (!/^[a-z][a-z_0-9]*$/.test(table)) throw Error('Unexpected table');
    let predicate;
    if (table === 'vq_diagnosis_notifications' && type === 'integer') {
      const keys = archived.map(r => r.id);
      if (!keys.every(Number.isSafeInteger)) throw Error('Missing internal ID');
      predicate = keys.join(',');
    } else if (['text','character varying'].includes(type)) {
      predicate = hidden;
    } else throw Error('Unknown student key');
    await db(`CREATE VIEW wannav_active."${table}" AS SELECT * FROM public."${table}"
      WHERE student_id IS NULL OR student_id NOT IN (${predicate}) WITH LOCAL CHECK OPTION`);
  }
  await db('SET LOCAL search_path=wannav_active,public');
  const check = await db(`SELECT 1 FROM students WHERE student_id IN (${hidden})`);
  if (check.rows.length) throw Error('Inactive roster filter');
}
