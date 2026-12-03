-- ============================================================================
--  UPDATE 3 — run ONCE in Supabase -> SQL Editor. Safe to re-run.
--  Adds: (1) a per-dataset prompt log (so the assistant remembers what you've
--        asked and can warn about conflicts), (2) "starts with" / "ends with"
--        operators (for prefix/suffix rules).
-- ============================================================================

-- ---- 1. prompt history ------------------------------------------------------
create table if not exists public.dataset_prompt_log (
  id          uuid primary key default gen_random_uuid(),
  dataset_id  uuid not null references public.datasets(id) on delete cascade,
  author_id   uuid references auth.users(id),
  prompt      text not null,
  created_at  timestamptz not null default now()
);
create index if not exists prompt_log_ds_idx on public.dataset_prompt_log(dataset_id, created_at desc);

alter table public.dataset_prompt_log enable row level security;
drop policy if exists prompt_log_select on public.dataset_prompt_log;
create policy prompt_log_select on public.dataset_prompt_log for select to authenticated
  using (public.can_view_dataset(dataset_id));
drop policy if exists prompt_log_insert on public.dataset_prompt_log;
create policy prompt_log_insert on public.dataset_prompt_log for insert to authenticated
  with check (public.can_view_dataset(dataset_id));

-- ---- 2. refreshed apply_operation (adds starts_with / ends_with) ------------
create or replace function public.apply_operation(
  p_dataset_id uuid,
  p_intent     jsonb,
  p_dry_run    boolean default true
) returns jsonb
language plpgsql security definer set search_path = public set statement_timeout = '120s' as $$
declare
  v_action    text := p_intent->>'action';
  v_col       text := p_intent->>'column';
  v_find      text := p_intent->>'find';
  v_replace   text := p_intent->>'replace';
  v_value     text := p_intent->>'value';
  v_match     text := coalesce(p_intent->>'match', 'contains');
  v_cols      text[];
  v_where     text := '';
  v_match_pred text;
  v_set_val   text;
  v_key       text;
  v_label     text;
  v_sql       text;
  v_count     int := 0;
  v_sample    jsonb;
  f           jsonb;
  v_fcol text; v_fop text; v_fval text; v_pred text;
begin
  -- -- permission --------------------------------------------------------------
  if v_action in ('add_column','delete_column') then
    if not can_admin_dataset(p_dataset_id) then
      raise exception 'Changing columns requires owner or admin access';
    end if;
  else
    if not can_edit_dataset(p_dataset_id) then
      raise exception 'You need edit access to change data';
    end if;
  end if;

  -- -- known columns ------------------------------------------------------------
  select array_agg(value->>'key') into v_cols
    from datasets d, jsonb_array_elements(d.columns) value where d.id = p_dataset_id;

  if v_action in ('find_replace','set_value','clear_value','delete_column') then
    if v_col is null or not (v_col = any(v_cols)) then
      raise exception 'Unknown column: %', coalesce(v_col,'(null)');
    end if;
  end if;

  -- -- optional WHERE from intent.where ----------------------------------------
  if p_intent ? 'where' and jsonb_typeof(p_intent->'where') = 'array' then
    for f in select * from jsonb_array_elements(p_intent->'where') loop
      v_fcol := f->>'column';
      v_fop  := coalesce(f->>'op','contains');
      v_fval := f->>'value';
      if v_fcol is null or not (v_fcol = any(v_cols)) then
        raise exception 'Unknown column in condition: %', coalesce(v_fcol,'(null)');
      end if;
      if    v_fop = 'eq'        then v_pred := format('(data->>%L) = %L', v_fcol, v_fval);
      elsif v_fop = 'neq'       then v_pred := format('(data->>%L) is distinct from %L', v_fcol, v_fval);
      elsif v_fop = 'contains'  then v_pred := format('(data->>%L) ilike %L', v_fcol, '%'||coalesce(v_fval,'')||'%');
      elsif v_fop = 'starts_with' then v_pred := format('(data->>%L) ilike %L', v_fcol, coalesce(v_fval,'')||'%');
      elsif v_fop = 'ends_with'   then v_pred := format('(data->>%L) ilike %L', v_fcol, '%'||coalesce(v_fval,''));
      elsif v_fop = 'blank'     then v_pred := format('((data->>%L) is null or (data->>%L) = '''')', v_fcol, v_fcol);
      elsif v_fop = 'not_blank' then v_pred := format('((data->>%L) is not null and (data->>%L) <> '''')', v_fcol, v_fcol);
      else  raise exception 'Unsupported condition op: %', v_fop;
      end if;
      v_where := case when v_where = '' then v_pred else v_where || ' and ' || v_pred end;
    end loop;
  end if;

  -- -- per action ---------------------------------------------------------------
  if v_action = 'find_replace' then
    if v_match = 'exact' then v_match_pred := format('(data->>%L) = %L', v_col, v_find);
    else                      v_match_pred := format('(data->>%L) ilike %L', v_col, '%'||coalesce(v_find,'')||'%');
    end if;
    v_where := case when v_where = '' then v_match_pred else '('||v_where||') and ('||v_match_pred||')' end;

    if p_dry_run then
      execute format('select count(*)::int from dataset_rows where dataset_id = %L and %s', p_dataset_id, v_where) into v_count;
    else
      if v_match = 'exact' then
        v_sql := format('update dataset_rows set data = jsonb_set(data, array[%L], to_jsonb(%L::text)) where dataset_id = %L and %s',
                        v_col, v_replace, p_dataset_id, v_where);
      else
        v_sql := format('update dataset_rows set data = jsonb_set(data, array[%L], to_jsonb(replace(data->>%L, %L, %L))) where dataset_id = %L and %s',
                        v_col, v_col, v_find, v_replace, p_dataset_id, v_where);
      end if;
      execute v_sql; get diagnostics v_count = row_count;
    end if;

  elsif v_action in ('set_value','clear_value') then
    v_set_val := case when v_action = 'clear_value' then '' else coalesce(v_value,'') end;
    v_where   := case when v_where = '' then 'true' else v_where end;
    if p_dry_run then
      execute format('select count(*)::int from dataset_rows where dataset_id = %L and %s', p_dataset_id, v_where) into v_count;
    else
      execute format('update dataset_rows set data = jsonb_set(data, array[%L], to_jsonb(%L::text)) where dataset_id = %L and %s',
                     v_col, v_set_val, p_dataset_id, v_where);
      get diagnostics v_count = row_count;
    end if;

  elsif v_action = 'delete_rows' then
    v_where := case when v_where = '' then 'true' else v_where end;
    if p_dry_run then
      execute format('select count(*)::int from dataset_rows where dataset_id = %L and %s', p_dataset_id, v_where) into v_count;
    else
      execute format('delete from dataset_rows where dataset_id = %L and %s', p_dataset_id, v_where);
      get diagnostics v_count = row_count;
    end if;

  elsif v_action = 'add_column' then
    v_label := coalesce(p_intent->>'label', p_intent->>'column', 'New Column');
    v_key   := coalesce(p_intent->>'key', lower(regexp_replace(v_label, '[^a-zA-Z0-9]+', '_', 'g')));
    v_key   := trim(both '_' from v_key);
    if v_key = '' then v_key := 'column_' || (coalesce(array_length(v_cols,1),0)+1); end if;
    if v_key = any(v_cols) then raise exception 'Column already exists: %', v_key; end if;
    -- Metadata only. A missing JSON key renders as blank, so a new column shows
    -- empty for every existing row without rewriting any of them — instant on
    -- any dataset size. (Fill it via editing or a set_value instruction.)
    -- Insert at the requested position: after <ref>, before <ref>, or at the end.
    if not p_dry_run then
      declare
        v_newcol  jsonb := jsonb_build_object('key',v_key,'label',v_label,'type','text');
        v_ref     text  := coalesce(p_intent->>'after', p_intent->>'before');
        v_before  boolean := (p_intent ? 'before') and not (p_intent ? 'after');
        v_curcols jsonb;
        v_result  jsonb := '[]'::jsonb;
        c_elem    jsonb;
        v_done    boolean := false;
      begin
        select columns into v_curcols from datasets where id = p_dataset_id;
        if v_ref is null then
          v_result := v_curcols || jsonb_build_array(v_newcol);
        else
          for c_elem in select value from jsonb_array_elements(v_curcols) loop
            if v_before and (c_elem->>'key') = v_ref and not v_done then
              v_result := v_result || jsonb_build_array(v_newcol);
              v_done := true;
            end if;
            v_result := v_result || jsonb_build_array(c_elem);
            if not v_before and (c_elem->>'key') = v_ref and not v_done then
              v_result := v_result || jsonb_build_array(v_newcol);
              v_done := true;
            end if;
          end loop;
          if not v_done then
            v_result := v_result || jsonb_build_array(v_newcol);
          end if;
        end if;
        update datasets set columns = v_result, updated_at = now() where id = p_dataset_id;
      end;
    end if;
    return jsonb_build_object('action',v_action,'affected',0,'column_key',v_key,'dry_run',p_dry_run);

  elsif v_action = 'delete_column' then
    -- Metadata only. The column disappears from the schema (so it never shows or
    -- exports); the underlying values stay in the row JSON but are hidden. This
    -- avoids rewriting every row — instant on any dataset size.
    if not p_dry_run then
      update datasets
         set columns = coalesce((select jsonb_agg(c) from jsonb_array_elements(columns) c where c->>'key' <> v_col), '[]'::jsonb),
             updated_at = now()
       where id = p_dataset_id;
    end if;
    return jsonb_build_object('action',v_action,'affected',0,'column_key',v_col,'dry_run',p_dry_run);

  else
    raise exception 'Unsupported action: %', coalesce(v_action,'(null)');
  end if;

  -- sample of affected rows for the preview
  if p_dry_run and v_action in ('find_replace','set_value','clear_value','delete_rows') then
    execute format('select coalesce(jsonb_agg(t),''[]''::jsonb) from (select data from dataset_rows where dataset_id = %L and %s limit 5) t', p_dataset_id, v_where)
      into v_sample;
  end if;

  return jsonb_build_object('action',v_action,'affected',v_count,'sample',coalesce(v_sample,'[]'::jsonb),'dry_run',p_dry_run);
end; $$;

grant execute on function public.apply_operation(uuid,jsonb,boolean) to authenticated;
