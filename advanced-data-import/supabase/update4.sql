-- ============================================================================
--  UPDATE 4 — run ONCE in Supabase -> SQL Editor. Safe to re-run.
--  Adds a function the assistant uses to LIST the unique values of a column
--  (e.g. "give me the unique values of Type") without filtering the sheet.
-- ============================================================================

create or replace function public.distinct_values(p_dataset_id uuid, p_col text, p_limit int default 300)
returns table(value text, cnt bigint)
language plpgsql security definer set search_path = public stable as $$
declare v_cols text[];
begin
  if not can_view_dataset(p_dataset_id) then raise exception 'No access to this dataset'; end if;
  select array_agg(c->>'key') into v_cols from datasets d, jsonb_array_elements(d.columns) c where d.id = p_dataset_id;
  if not (p_col = any(v_cols)) then raise exception 'Unknown column: %', p_col; end if;
  return query execute format(
    'select (data->>%L) as value, count(*)::bigint as cnt from dataset_rows where dataset_id = %L group by (data->>%L) order by cnt desc, 1 limit %s',
    p_col, p_dataset_id, p_col, greatest(1, least(coalesce(p_limit, 300), 1000))
  );
end; $$;
grant execute on function public.distinct_values(uuid,text,int) to authenticated;
