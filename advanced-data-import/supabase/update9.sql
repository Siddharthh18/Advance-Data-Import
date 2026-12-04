-- ===========================================================================
-- update9.sql  —  UNDO for assistant changes
--
-- Before a change runs, we snapshot exactly what it will touch (the affected
-- column's values, and/or the column list, and/or full rows about to be
-- deleted). The assistant shows an "Undo" button that restores that snapshot.
-- Only the last few snapshots per dataset are kept.
--
-- Run once in the Supabase SQL editor. Safe to re-run.
-- ===========================================================================

create table if not exists public.dataset_undo (
  id         uuid primary key default gen_random_uuid(),
  dataset_id uuid not null references public.datasets(id) on delete cascade,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  label      text,
  payload    jsonb not null default '{}'::jsonb
);
create index if not exists dataset_undo_ds_idx on public.dataset_undo(dataset_id, created_at desc);

alter table public.dataset_undo enable row level security;
do $$ begin
  create policy dataset_undo_rw on public.dataset_undo
    for all using (can_edit_dataset(dataset_id)) with check (can_edit_dataset(dataset_id));
exception when duplicate_object then null; end $$;

-- Build the " and (...)" WHERE text from a conditions array (same shape as
-- count_rows). Returns '' for no conditions. SECURITY DEFINER-safe (literals).
create or replace function public.build_where(p_dataset_id uuid, p_where jsonb)
returns text language plpgsql stable set search_path = public as $$
declare
  v_cols text[]; v_sql text := ''; v_cond jsonb;
  v_col text; v_op text; v_val text; v_cs boolean; v_esc text;
begin
  select array_agg(c->>'key') into v_cols from datasets d, jsonb_array_elements(d.columns) c where d.id = p_dataset_id;
  for v_cond in select * from jsonb_array_elements(coalesce(p_where, '[]'::jsonb)) loop
    v_col := v_cond->>'column'; v_op := coalesce(v_cond->>'op','contains');
    v_val := coalesce(v_cond->>'value',''); v_cs := coalesce((v_cond->>'cs')::boolean,false);
    if v_col is null or not (v_col = any(v_cols)) then raise exception 'Unknown column: %', coalesce(v_col,''); end if;
    v_esc := replace(replace(replace(v_val,'\','\\'),'%','\%'),'_','\_');
    if v_op = 'blank' then v_sql := v_sql || format(' and (data->>%L is null or data->>%L = '''')', v_col, v_col);
    elsif v_op = 'not_blank' then v_sql := v_sql || format(' and (data->>%L is not null and data->>%L <> '''')', v_col, v_col);
    elsif v_op = 'eq' then if v_cs then v_sql := v_sql || format(' and data->>%L = %L', v_col, v_val); else v_sql := v_sql || format(' and lower(data->>%L) = lower(%L)', v_col, v_val); end if;
    elsif v_op = 'neq' then if v_cs then v_sql := v_sql || format(' and (data->>%L is distinct from %L)', v_col, v_val); else v_sql := v_sql || format(' and (lower(data->>%L) is distinct from lower(%L))', v_col, v_val); end if;
    elsif v_op = 'contains' then if v_cs then v_sql := v_sql || format(' and data->>%L like %L', v_col, '%'||v_esc||'%'); else v_sql := v_sql || format(' and data->>%L ilike %L', v_col, '%'||v_esc||'%'); end if;
    elsif v_op = 'starts_with' then if v_cs then v_sql := v_sql || format(' and data->>%L like %L', v_col, v_esc||'%'); else v_sql := v_sql || format(' and data->>%L ilike %L', v_col, v_esc||'%'); end if;
    elsif v_op = 'ends_with' then if v_cs then v_sql := v_sql || format(' and data->>%L like %L', v_col, '%'||v_esc); else v_sql := v_sql || format(' and data->>%L ilike %L', v_col, '%'||v_esc); end if;
    end if;
  end loop;
  return v_sql;
end; $$;

-- Take a snapshot before a change. Returns the undo id (or null on no access).
create or replace function public.undo_snapshot(
  p_dataset_id   uuid,
  p_label        text,
  p_columns      text[]  default '{}',   -- column values to save (cell changes)
  p_save_columns boolean default false,  -- save the column list (add/remove column)
  p_delete_where jsonb   default null    -- save full rows about to be deleted
) returns uuid
language plpgsql security definer set search_path = public set statement_timeout = '180s' as $$
declare
  v_id uuid; v_payload jsonb := '{}'::jsonb; v_cells jsonb := '{}'::jsonb;
  v_col text; v_colvals jsonb; v_rows jsonb;
begin
  if not can_edit_dataset(p_dataset_id) then return null; end if;

  if array_length(p_columns, 1) is not null then
    foreach v_col in array p_columns loop
      if v_col is not null and v_col <> '' then
        execute format('select coalesce(jsonb_object_agg(id::text, data->>%L), ''{}''::jsonb) from dataset_rows where dataset_id = %L', v_col, p_dataset_id) into v_colvals;
        v_cells := v_cells || jsonb_build_object(v_col, v_colvals);
      end if;
    end loop;
    if v_cells <> '{}'::jsonb then v_payload := v_payload || jsonb_build_object('cells', v_cells); end if;
  end if;

  if p_save_columns then
    v_payload := v_payload || jsonb_build_object('columns', (select columns from datasets where id = p_dataset_id));
  end if;

  if p_delete_where is not null then
    execute 'select coalesce(jsonb_agg(jsonb_build_object(''id'',id,''row_index'',row_index,''data'',data,''status'',status)), ''[]''::jsonb) from dataset_rows where dataset_id = '
      || quote_literal(p_dataset_id::text) || '::uuid' || build_where(p_dataset_id, p_delete_where)
      into v_rows;
    v_payload := v_payload || jsonb_build_object('rows', v_rows);
  end if;

  insert into dataset_undo(dataset_id, created_by, label, payload)
    values (p_dataset_id, auth.uid(), p_label, v_payload) returning id into v_id;

  -- keep only the last 3 snapshots per dataset
  delete from dataset_undo where dataset_id = p_dataset_id and id not in (
    select id from dataset_undo where dataset_id = p_dataset_id order by created_at desc limit 3
  );
  return v_id;
end; $$;

grant execute on function public.undo_snapshot(uuid, text, text[], boolean, jsonb) to authenticated;

-- Restore a snapshot (one-shot: the entry is consumed).
create or replace function public.undo_apply(p_undo_id uuid)
returns int language plpgsql security definer set search_path = public set statement_timeout = '180s' as $$
declare v_ds uuid; v_payload jsonb; v_col text; v_vals jsonb; v_n int := 0;
begin
  select dataset_id, payload into v_ds, v_payload from dataset_undo where id = p_undo_id;
  if v_ds is null then raise exception 'There is nothing to undo (it may have expired).'; end if;
  if not can_edit_dataset(v_ds) then raise exception 'You need edit access to undo.'; end if;

  if v_payload ? 'cells' then
    for v_col in select jsonb_object_keys(v_payload->'cells') loop
      v_vals := v_payload->'cells'->v_col;
      execute format(
        'update dataset_rows r set data = jsonb_set(data, array[%L], case when e.value is null then ''null''::jsonb else to_jsonb(e.value) end), updated_at = now()
           from jsonb_each_text(%L::jsonb) e(key, value) where r.id = e.key::uuid and r.dataset_id = %L',
        v_col, v_vals::text, v_ds);
    end loop;
  end if;

  if v_payload ? 'columns' then
    update datasets set columns = v_payload->'columns', updated_at = now() where id = v_ds;
  end if;

  if v_payload ? 'rows' then
    insert into dataset_rows(id, dataset_id, row_index, data, status)
    select (r->>'id')::uuid, v_ds, (r->>'row_index')::bigint, r->'data', (r->>'status')
      from jsonb_array_elements(v_payload->'rows') r
    on conflict (id) do nothing;
    get diagnostics v_n = row_count;
  end if;

  delete from dataset_undo where id = p_undo_id;
  return v_n;
end; $$;

grant execute on function public.undo_apply(uuid) to authenticated;
