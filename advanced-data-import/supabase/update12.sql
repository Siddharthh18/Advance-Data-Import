-- ===========================================================================
-- update12.sql  —  "page_rows": fetch a filtered page SERVER-SIDE
--
-- Why: the grid used to read the page straight from PostgREST
-- (supabase.from('dataset_rows').ilike(...).range(...)). On 82k JSONB rows a
-- "contains" filter is a leading-wildcard scan with no index, so on a COLD
-- cache it could exceed the PostgREST role's short statement_timeout (~8s) and
-- come back as an ERROR. The grid then kept the previous (unfiltered) rows,
-- while count_rows — which runs server-side with a 120s timeout — still
-- returned the correct number. Result: the header said "1 rows" over a grid
-- that still showed everything, and the SAME filter "worked" on the second try
-- only because the scan was now warm.
--
-- This function does the page fetch the same way count_rows does the count:
-- server-side, SECURITY DEFINER, identical WHERE building + escaping, and the
-- same long statement_timeout. The rows and the count can no longer disagree,
-- and a cold scan no longer fails.
--
-- Run once in the Supabase SQL editor. Safe to re-run.
-- ===========================================================================

create or replace function public.page_rows(
  p_dataset_id uuid,
  p_where      jsonb default '[]'::jsonb,
  p_offset     int   default 0,
  p_limit      int   default 50
) returns table(id uuid, row_index bigint, data jsonb, status text)
language plpgsql security definer set search_path = public set statement_timeout = '120s' stable as $$
declare
  v_cols text[];
  v_sql  text;
  v_cond jsonb;
  v_col  text; v_op text; v_val text; v_cs boolean; v_esc text;
begin
  if not can_view_dataset(p_dataset_id) then raise exception 'No access to this dataset'; end if;

  select array_agg(c->>'key') into v_cols
    from datasets d, jsonb_array_elements(d.columns) c where d.id = p_dataset_id;

  v_sql := 'select id, row_index, data, status from dataset_rows where dataset_id = '
           || quote_literal(p_dataset_id::text) || '::uuid';

  -- identical filter logic to count_rows() so a page and its count always match
  for v_cond in select * from jsonb_array_elements(coalesce(p_where, '[]'::jsonb)) loop
    v_col := v_cond->>'column';
    v_op  := coalesce(v_cond->>'op', 'contains');
    v_val := coalesce(v_cond->>'value', '');
    v_cs  := coalesce((v_cond->>'cs')::boolean, false);
    if v_col is null or not (v_col = any(v_cols)) then raise exception 'Unknown column: %', coalesce(v_col, ''); end if;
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

  v_sql := v_sql || ' order by row_index asc offset '
           || greatest(coalesce(p_offset, 0), 0)::text
           || ' limit ' || least(greatest(coalesce(p_limit, 50), 1), 1000)::text;

  return query execute v_sql;
end; $$;

grant execute on function public.page_rows(uuid, jsonb, int, int) to authenticated;
