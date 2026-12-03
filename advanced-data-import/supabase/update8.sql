-- ===========================================================================
-- update8.sql  —  reliable row COUNT in the database (fixes blank / not-empty /
--                 "Something went wrong" on large sheets)
--
-- The assistant and the grid used to build count filters in the browser with
-- PostgREST (.or / .not / empty-string comparisons). On 82k rows those scans
-- were flaky: an empty-string filter could time out or return 0, and the error
-- was swallowed — so "how many blank" gave 0 on one column but worked on another.
--
-- This moves counting into one SQL function with correct NULL/"" handling, case
-- control, wildcard escaping, and a raised statement timeout.
--
-- Run once in the Supabase SQL editor. Safe to re-run.
--   p_where: [{ "column": "<key>", "op": "...", "value": "...", "cs": false }, ...]
--   ops: eq, neq, contains, starts_with, ends_with, blank, not_blank
-- ===========================================================================

create or replace function public.count_rows(
  p_dataset_id uuid,
  p_where      jsonb default '[]'::jsonb
) returns bigint
language plpgsql security definer set search_path = public set statement_timeout = '120s' stable as $$
declare
  v_cols  text[];
  v_sql   text;
  v_cond  jsonb;
  v_col   text;
  v_op    text;
  v_val   text;
  v_cs    boolean;
  v_esc   text;
  v_count bigint;
begin
  if not can_view_dataset(p_dataset_id) then
    raise exception 'No access to this dataset';
  end if;

  select array_agg(c->>'key') into v_cols
    from datasets d, jsonb_array_elements(d.columns) c where d.id = p_dataset_id;

  v_sql := 'select count(*)::bigint from dataset_rows where dataset_id = ' || quote_literal(p_dataset_id::text) || '::uuid';

  for v_cond in select * from jsonb_array_elements(coalesce(p_where, '[]'::jsonb)) loop
    v_col := v_cond->>'column';
    v_op  := coalesce(v_cond->>'op', 'contains');
    v_val := coalesce(v_cond->>'value', '');
    v_cs  := coalesce((v_cond->>'cs')::boolean, false);

    if v_col is null or not (v_col = any(v_cols)) then
      raise exception 'Unknown column: %', coalesce(v_col, '');
    end if;

    -- escape LIKE wildcards so a literal % or _ in the value matches itself
    v_esc := replace(replace(replace(v_val, '\', '\\'), '%', '\%'), '_', '\_');

    if v_op = 'blank' then
      v_sql := v_sql || format(' and (data->>%L is null or data->>%L = '''')', v_col, v_col);
    elsif v_op = 'not_blank' then
      v_sql := v_sql || format(' and (data->>%L is not null and data->>%L <> '''')', v_col, v_col);
    elsif v_op = 'eq' then
      if v_cs then v_sql := v_sql || format(' and data->>%L = %L', v_col, v_val);
      else        v_sql := v_sql || format(' and lower(data->>%L) = lower(%L)', v_col, v_val); end if;
    elsif v_op = 'neq' then
      if v_cs then v_sql := v_sql || format(' and (data->>%L is distinct from %L)', v_col, v_val);
      else        v_sql := v_sql || format(' and (lower(data->>%L) is distinct from lower(%L))', v_col, v_val); end if;
    elsif v_op = 'contains' then
      if v_cs then v_sql := v_sql || format(' and data->>%L like %L', v_col, '%' || v_esc || '%');
      else        v_sql := v_sql || format(' and data->>%L ilike %L', v_col, '%' || v_esc || '%'); end if;
    elsif v_op = 'starts_with' then
      if v_cs then v_sql := v_sql || format(' and data->>%L like %L', v_col, v_esc || '%');
      else        v_sql := v_sql || format(' and data->>%L ilike %L', v_col, v_esc || '%'); end if;
    elsif v_op = 'ends_with' then
      if v_cs then v_sql := v_sql || format(' and data->>%L like %L', v_col, '%' || v_esc);
      else        v_sql := v_sql || format(' and data->>%L ilike %L', v_col, '%' || v_esc); end if;
    end if;
  end loop;

  execute v_sql into v_count;
  return coalesce(v_count, 0);
end; $$;

grant execute on function public.count_rows(uuid, jsonb) to authenticated;
