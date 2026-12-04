-- ===========================================================================
-- update11.sql  —  "compute": run an AI-written READ-ONLY query to fill a column
--
-- This is the flexible path for commands the fixed operations can't express
-- (running counters, cross-row lookups, derived/formatted values, etc.). The
-- AI writes a SELECT over a scoped `rows` CTE that returns (id, value); the
-- server validates it is a single read-only SELECT, then previews it or applies
-- it. The ONLY write the server performs is its own controlled UPDATE of the one
-- target column, and it snapshots an undo of just the affected rows in the same
-- statement. The AI SQL can never modify or delete anything.
--
-- Run once in the Supabase SQL editor. Safe to re-run.
--   p_sql must: start with select/with, be one statement (no ';'), read only the
--   provided `rows` CTE (columns: id uuid, data jsonb, row_index bigint,
--   status text), and return two columns aliased `id` and `value`.
-- ===========================================================================

create or replace function public.compute_transform(
  p_dataset_id uuid,
  p_target     text,
  p_sql        text,
  p_dry_run    boolean default true,
  p_label      text default 'compute'
) returns jsonb
language plpgsql security definer set search_path = public set statement_timeout = '90s' as $$
declare
  v_cols text[];
  v_lit  text := quote_literal(p_dataset_id::text) || '::uuid';
  v_low  text := lower(coalesce(p_sql, ''));
  v_rows text;
  v_diff text;
  v_sql  text;
  v_out  jsonb;
begin
  if not can_edit_dataset(p_dataset_id) then
    raise exception 'You need edit access to change data';
  end if;

  select array_agg(c->>'key') into v_cols from datasets d, jsonb_array_elements(d.columns) c where d.id = p_dataset_id;
  if p_target is null or not (p_target = any(v_cols)) then
    raise exception 'Unknown target column: %', coalesce(p_target, '');
  end if;

  -- ---- validate: a single, read-only SELECT over the provided rows CTE --------
  if btrim(coalesce(p_sql, '')) = '' then raise exception 'No query to run'; end if;
  if position(';' in p_sql) > 0 then raise exception 'The query must be a single statement (no ";").'; end if;
  if position('\' in p_sql) > 0 then raise exception 'The query contains a disallowed character.'; end if;
  if v_low !~ '^\s*(with|select)\s' then raise exception 'The query must be a SELECT.'; end if;
  if v_low ~ '\y(insert|update|delete|drop|alter|truncate|create|grant|revoke|merge|call|do|copy|vacuum|analyze|reindex|comment|lock|listen|notify|execute|prepare|set|reset|dblink|dataset_rows|datasets|dataset_undo|dataset_shares|dataset_invites|dataset_prompt_log|profiles|information_schema|current_setting|set_config|lo_import|lo_export)\y'
     or v_low ~ '\ypg_'
     or v_low ~ 'pg_catalog' then
    raise exception 'The query uses something that is not allowed in a read-only transform.';
  end if;

  v_rows := 'with rows as (select id, data, row_index, status from dataset_rows where dataset_id = ' || v_lit || ')';
  v_diff := format(
    ' diff as (select c.id, (c.value)::text as nv, r.data->>%L as ov from computed c '
    || ' join dataset_rows r on r.id = c.id and r.dataset_id = %s '
    || ' where coalesce(r.data->>%L, '''') is distinct from coalesce((c.value)::text, ''''))',
    p_target, v_lit, p_target);

  if p_dry_run then
    v_sql := v_rows || ', computed as ( ' || p_sql || ' ),' || v_diff
      || ' select jsonb_build_object('
      || '   ''count'', (select count(*) from diff),'
      || '   ''sample'', coalesce((select jsonb_agg(x) from (select jsonb_build_object(''from'', ov, ''to'', nv) x from diff limit 25) s), ''[]''::jsonb),'
      || '   ''dry_run'', true)';
    execute v_sql into v_out;
    return v_out;
  else
    v_sql := v_rows || ', computed as ( ' || p_sql || ' ),' || v_diff
      || ' , snap as (insert into dataset_undo(dataset_id, created_by, label, payload) select '
      ||     v_lit || ', auth.uid(), ' || quote_literal(p_label) || ', '
      ||     format('jsonb_build_object(''cells'', jsonb_build_object(%L, coalesce((select jsonb_object_agg(id::text, ov) from diff), ''{}''::jsonb)))', p_target)
      ||     ' returning id)'
      || format(' , upd as (update dataset_rows r set data = jsonb_set(data, array[%L], to_jsonb(d.nv)), updated_at = now() from diff d where r.id = d.id returning 1)', p_target)
      || ' select jsonb_build_object(''count'', (select count(*) from upd), ''undo_id'', (select id from snap), ''dry_run'', false)';
    execute v_sql into v_out;
    delete from dataset_undo where dataset_id = p_dataset_id and id not in (
      select id from dataset_undo where dataset_id = p_dataset_id order by created_at desc limit 3);
    return v_out;
  end if;
end; $$;

grant execute on function public.compute_transform(uuid, text, text, boolean, text) to authenticated;
