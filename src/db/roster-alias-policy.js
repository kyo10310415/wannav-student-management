// Offline only. Apply to an isolated copy after preparing the full roster, before starting workers.
export function aliasPolicySQL(decisions) {
  const aliases = decisions.rows.filter(r => r.action === 'archive');
  const ids = aliases.flatMap(r => [r.id, r.primary]);
  if (aliases.length !== 2 || new Set(ids).size !== 4 ||
      ids.some(id => typeof id !== 'string' || !/^[A-Z0-9-]{1,50}$/.test(id)) ||
      aliases.some(r => !/^[a-f0-9]{64}$/.test(r.identity)))
    throw Error('Invalid reviewed alias pairs');
  const pairs = aliases.map(r => `('${r.id}','${r.primary}','${r.identity}')`).join(',');
  const excluded = aliases.map(r => `'${r.id}'`).join(',');
  return `BEGIN;
SET LOCAL search_path=pg_catalog,public;
SET LOCAL lock_timeout='4s';
DO $guard$
DECLARE
  target record;
  hidden_ids integer[];
  predicate text;
BEGIN
  IF current_setting('wannav.isolated_copy',true) IS DISTINCT FROM 'on'
     OR EXISTS (SELECT FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Requires isolated copy and non-bypass owner';
  END IF;
  LOCK TABLE public.students IN SHARE ROW EXCLUSIVE MODE;
  SELECT array_agg(a.id) INTO hidden_ids
    FROM (VALUES ${pairs}) AS pairs(alias_id,primary_id,fingerprint)
    JOIN public.students a ON a.student_id=pairs.alias_id
    JOIN public.students p ON p.student_id=pairs.primary_id
    WHERE a.notion_page_id::uuid=p.notion_page_id::uuid
      AND regexp_replace(a.name,'[[:space:]　]','','g')=regexp_replace(p.name,'[[:space:]　]','','g')
      AND encode(sha256(convert_to(array_to_json(ARRAY[a.student_id::text,
        replace(lower(a.notion_page_id::text),'-',''),a.name::text])::text,'UTF8')),'hex')=pairs.fingerprint;
  IF cardinality(hidden_ids) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Reviewed identity mismatch';
  END IF;
  FOR target IN
    SELECT c.oid, c.relname, a.atttypid FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='student_id' AND NOT a.attisdropped
    WHERE n.nspname='public' AND c.relkind IN ('r','p') ORDER BY c.oid
  LOOP
    EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE',target.relname);
    IF EXISTS (SELECT FROM pg_policy WHERE polrelid=target.oid)
       OR EXISTS (SELECT FROM pg_class WHERE oid=target.oid AND (relrowsecurity OR relforcerowsecurity)) THEN
      RAISE EXCEPTION 'Existing policy requires review';
    END IF;
    IF target.relname='vq_diagnosis_notifications' AND target.atttypid='integer'::regtype THEN
      predicate := format('student_id IS NULL OR student_id <> ALL (%L::integer[])',hidden_ids);
    ELSIF target.atttypid IN ('text'::regtype,'varchar'::regtype) THEN
      predicate := $expr$student_id IS NULL OR student_id NOT IN (${excluded})$expr$;
    ELSE
      RAISE EXCEPTION 'Unknown student key type';
    END IF;
    EXECUTE format('CREATE POLICY reviewed_roster ON public.%I USING (%s) WITH CHECK (%s)',
                   target.relname,predicate,predicate);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',target.relname);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',target.relname);
  END LOOP;
  IF EXISTS (SELECT FROM public.students WHERE student_id IN (${excluded}))
     OR NOT row_security_active('public.students') THEN
    RAISE EXCEPTION 'Alias filter inactive';
  END IF;
END $guard$;
COMMIT;
`;
}
