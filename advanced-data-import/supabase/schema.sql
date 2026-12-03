-- ============================================================================
--  ADVANCED DATA IMPORT TOOL  —  Supabase schema
--  Run this whole file once in  Supabase Dashboard -> SQL Editor -> New query.
--  It is safe to re-run (idempotent-ish): it drops & recreates functions/policies.
-- ============================================================================

create extension if not exists pgcrypto;        -- gen_random_uuid()
create extension if not exists pg_trgm;          -- fast ILIKE column-filter search

-- ----------------------------------------------------------------------------
-- 1. TABLES
-- ----------------------------------------------------------------------------

-- Mirror of auth.users so we can look people up by email (for sharing/mentions)
create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text,
  full_name   text,
  avatar_url  text,
  created_at  timestamptz not null default now()
);

-- One row per imported sheet
create table if not exists public.datasets (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references auth.users(id) on delete cascade,
  name        text not null,
  source_type text not null default 'excel',          -- 'excel' | 'google_sheet'
  source_ref  text,                                    -- filename or sheet URL
  columns     jsonb not null default '[]'::jsonb,      -- [{key,label,type}]
  row_count   bigint not null default 0,
  public_access text,                                  -- null | 'view' | 'edit' (anyone signed in)
  ai_rules    text,                                    -- rules/context the assistant follows
  prefix_map        jsonb not null default '{}'::jsonb, -- 'FG Prefix' lookup: PREFIX -> item group
  group_prefix_map  jsonb not null default '{}'::jsonb, -- Item Group -> New Prefix (fills New Item Prefix)
  item_group_fields jsonb not null default '{}'::jsonb, -- which column plays each role in the formula
  prefix_table_text text,                              -- the raw pasted "Item Group | Current | New" table
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists datasets_owner_idx on public.datasets(owner_id);

-- The actual data: one row per spreadsheet row, cells live in a JSONB object.
-- This keeps the schema uniform no matter what columns a sheet has.
create table if not exists public.dataset_rows (
  id          uuid primary key default gen_random_uuid(),
  dataset_id  uuid not null references public.datasets(id) on delete cascade,
  row_index   bigint not null,                         -- original order
  data        jsonb not null default '{}'::jsonb,      -- { col_key: value }
  status      text,                                    -- null|'to_review'|'has_question'|'fixed'
  updated_at  timestamptz not null default now(),
  updated_by  uuid references auth.users(id)
);
-- Core index used for ordering + fast "rows of this dataset" lookups
create index if not exists dataset_rows_ds_idx on public.dataset_rows(dataset_id, row_index);
create index if not exists dataset_rows_status_idx on public.dataset_rows(dataset_id, status);
-- Optional: speeds up @> containment filters. Adds write cost on bulk import.
-- Uncomment if you filter very large datasets often.
-- create index if not exists dataset_rows_data_gin on public.dataset_rows using gin (data jsonb_path_ops);

-- Sharing: who else can see/edit a dataset, and at what level
create table if not exists public.dataset_shares (
  id          uuid primary key default gen_random_uuid(),
  dataset_id  uuid not null references public.datasets(id) on delete cascade,
  shared_with uuid not null references auth.users(id) on delete cascade,
  permission  text not null default 'view',            -- 'view' | 'edit' | 'admin'
  created_at  timestamptz not null default now(),
  unique (dataset_id, shared_with)
);
create index if not exists shares_ds_idx   on public.dataset_shares(dataset_id);
create index if not exists shares_user_idx on public.dataset_shares(shared_with);

-- Collaboration notes (dataset-level or row-level) with @mentions
create table if not exists public.notes (
  id          uuid primary key default gen_random_uuid(),
  dataset_id  uuid not null references public.datasets(id) on delete cascade,
  row_id      uuid references public.dataset_rows(id) on delete cascade,
  author_id   uuid not null references auth.users(id) on delete cascade,
  body        text not null,
  mentions    uuid[] not null default '{}',
  created_at  timestamptz not null default now()
);
create index if not exists notes_ds_idx on public.notes(dataset_id, created_at);
create index if not exists notes_row_idx on public.notes(row_id);

-- Pending email invites: share with someone by email before they've signed in.
create table if not exists public.dataset_invites (
  id          uuid primary key default gen_random_uuid(),
  dataset_id  uuid not null references public.datasets(id) on delete cascade,
  email       text not null,
  permission  text not null default 'view',
  invited_by  uuid references auth.users(id),
  created_at  timestamptz not null default now(),
  unique (dataset_id, email)
);
create index if not exists invites_ds_idx    on public.dataset_invites(dataset_id);
create index if not exists invites_email_idx on public.dataset_invites(lower(email));

-- Log of prompts given to the assistant (so it can recall and flag conflicts).
create table if not exists public.dataset_prompt_log (
  id          uuid primary key default gen_random_uuid(),
  dataset_id  uuid not null references public.datasets(id) on delete cascade,
  author_id   uuid references auth.users(id),
  prompt      text not null,
  created_at  timestamptz not null default now()
);
create index if not exists prompt_log_ds_idx on public.dataset_prompt_log(dataset_id, created_at desc);

-- ----------------------------------------------------------------------------
-- 2. PERMISSION HELPERS  (SECURITY DEFINER so they bypass RLS and never recurse)
-- ----------------------------------------------------------------------------

create or replace function public.is_dataset_owner(d_id uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (select 1 from datasets where id = d_id and owner_id = auth.uid());
$$;

create or replace function public.can_view_dataset(d_id uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (select 1 from datasets where id = d_id and owner_id = auth.uid())
      or exists (select 1 from dataset_shares where dataset_id = d_id and shared_with = auth.uid())
      or exists (select 1 from datasets where id = d_id and public_access in ('view','edit'));
$$;

create or replace function public.can_edit_dataset(d_id uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (select 1 from datasets where id = d_id and owner_id = auth.uid())
      or exists (select 1 from dataset_shares
                 where dataset_id = d_id and shared_with = auth.uid()
                   and permission in ('edit','admin'))
      or exists (select 1 from datasets where id = d_id and public_access = 'edit');
$$;

create or replace function public.can_admin_dataset(d_id uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (select 1 from datasets where id = d_id and owner_id = auth.uid())
      or exists (select 1 from dataset_shares
                 where dataset_id = d_id and shared_with = auth.uid() and permission = 'admin');
$$;

-- ----------------------------------------------------------------------------
-- 3. ROW LEVEL SECURITY
-- ----------------------------------------------------------------------------

alter table public.profiles       enable row level security;
alter table public.datasets       enable row level security;
alter table public.dataset_rows   enable row level security;
alter table public.dataset_shares enable row level security;
alter table public.notes          enable row level security;
alter table public.dataset_invites enable row level security;

-- profiles: everyone signed in can read (needed to resolve emails for sharing/mentions)
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select to authenticated using (true);
drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- datasets
drop policy if exists datasets_select on public.datasets;
create policy datasets_select on public.datasets for select to authenticated
  using (public.can_view_dataset(id));
drop policy if exists datasets_insert on public.datasets;
create policy datasets_insert on public.datasets for insert to authenticated
  with check (owner_id = auth.uid());
drop policy if exists datasets_update on public.datasets;
create policy datasets_update on public.datasets for update to authenticated
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());
drop policy if exists datasets_delete on public.datasets;
create policy datasets_delete on public.datasets for delete to authenticated
  using (owner_id = auth.uid());

-- dataset_rows (direct client writes require edit; status/cell edits also go
-- through SECURITY DEFINER rpcs below which enforce their own finer rules)
drop policy if exists rows_select on public.dataset_rows;
create policy rows_select on public.dataset_rows for select to authenticated
  using (public.can_view_dataset(dataset_id));
drop policy if exists rows_insert on public.dataset_rows;
create policy rows_insert on public.dataset_rows for insert to authenticated
  with check (public.can_edit_dataset(dataset_id));
drop policy if exists rows_update on public.dataset_rows;
create policy rows_update on public.dataset_rows for update to authenticated
  using (public.can_edit_dataset(dataset_id)) with check (public.can_edit_dataset(dataset_id));
drop policy if exists rows_delete on public.dataset_rows;
create policy rows_delete on public.dataset_rows for delete to authenticated
  using (public.can_edit_dataset(dataset_id));

-- dataset_shares (only the owner manages sharing)
drop policy if exists shares_select on public.dataset_shares;
create policy shares_select on public.dataset_shares for select to authenticated
  using (public.is_dataset_owner(dataset_id) or shared_with = auth.uid());
drop policy if exists shares_insert on public.dataset_shares;
create policy shares_insert on public.dataset_shares for insert to authenticated
  with check (public.is_dataset_owner(dataset_id));
drop policy if exists shares_update on public.dataset_shares;
create policy shares_update on public.dataset_shares for update to authenticated
  using (public.is_dataset_owner(dataset_id));
drop policy if exists shares_delete on public.dataset_shares;
create policy shares_delete on public.dataset_shares for delete to authenticated
  using (public.is_dataset_owner(dataset_id));

-- notes (anyone with view can comment; authors/owner can delete)
drop policy if exists notes_select on public.notes;
create policy notes_select on public.notes for select to authenticated
  using (public.can_view_dataset(dataset_id));
drop policy if exists notes_insert on public.notes;
create policy notes_insert on public.notes for insert to authenticated
  with check (public.can_view_dataset(dataset_id) and author_id = auth.uid());
drop policy if exists notes_delete on public.notes;
create policy notes_delete on public.notes for delete to authenticated
  using (author_id = auth.uid() or public.is_dataset_owner(dataset_id));

-- dataset_invites (only the owner manages invites)
drop policy if exists invites_select on public.dataset_invites;
create policy invites_select on public.dataset_invites for select to authenticated
  using (public.is_dataset_owner(dataset_id));
drop policy if exists invites_insert on public.dataset_invites;
create policy invites_insert on public.dataset_invites for insert to authenticated
  with check (public.is_dataset_owner(dataset_id) and invited_by = auth.uid());
drop policy if exists invites_update on public.dataset_invites;
create policy invites_update on public.dataset_invites for update to authenticated
  using (public.is_dataset_owner(dataset_id));
drop policy if exists invites_delete on public.dataset_invites;
create policy invites_delete on public.dataset_invites for delete to authenticated
  using (public.is_dataset_owner(dataset_id));

-- prompt log (anyone with view can log/read; used for assistant memory)
alter table public.dataset_prompt_log enable row level security;
drop policy if exists prompt_log_select on public.dataset_prompt_log;
create policy prompt_log_select on public.dataset_prompt_log for select to authenticated
  using (public.can_view_dataset(dataset_id));
drop policy if exists prompt_log_insert on public.dataset_prompt_log;
create policy prompt_log_insert on public.dataset_prompt_log for insert to authenticated
  with check (public.can_view_dataset(dataset_id));

-- ----------------------------------------------------------------------------
-- 4. PROFILE AUTO-CREATION ON SIGN-UP (+ convert pending invites to shares)
-- ----------------------------------------------------------------------------

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, full_name, avatar_url)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name'),
    new.raw_user_meta_data->>'avatar_url'
  )
  on conflict (id) do update
    set email = excluded.email,
        full_name = coalesce(excluded.full_name, public.profiles.full_name),
        avatar_url = coalesce(excluded.avatar_url, public.profiles.avatar_url);

  -- turn any pending email invites for this address into real shares
  insert into public.dataset_shares (dataset_id, shared_with, permission)
  select i.dataset_id, new.id, i.permission
  from public.dataset_invites i
  where lower(i.email) = lower(new.email)
  on conflict (dataset_id, shared_with) do nothing;

  delete from public.dataset_invites where lower(email) = lower(new.email);
  return new;
end; $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Backfill profiles for users that already exist
insert into public.profiles (id, email, full_name, avatar_url)
select id, email,
       coalesce(raw_user_meta_data->>'full_name', raw_user_meta_data->>'name'),
       raw_user_meta_data->>'avatar_url'
from auth.users
on conflict (id) do nothing;

-- keep dataset_rows.updated_at fresh
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end; $$;
drop trigger if exists rows_touch on public.dataset_rows;
create trigger rows_touch before update on public.dataset_rows
  for each row execute function public.touch_updated_at();

-- ----------------------------------------------------------------------------
-- 5. SAFE MUTATION RPCS (called from the app; they validate column + permission)
-- ----------------------------------------------------------------------------

-- Edit a single cell. Requires EDIT access.
create or replace function public.update_cell(p_row_id uuid, p_col text, p_value text)
returns void language plpgsql security definer set search_path = public as $$
declare v_ds uuid; v_cols text[];
begin
  select dataset_id into v_ds from dataset_rows where id = p_row_id;
  if v_ds is null then raise exception 'Row not found'; end if;
  if not can_edit_dataset(v_ds) then raise exception 'You need edit access to change data'; end if;
  select array_agg(value->>'key') into v_cols
    from datasets d, jsonb_array_elements(d.columns) value where d.id = v_ds;
  if not (p_col = any(v_cols)) then raise exception 'Unknown column: %', p_col; end if;
  update dataset_rows
     set data = jsonb_set(data, array[p_col], to_jsonb(p_value::text)),
         updated_by = auth.uid()
   where id = p_row_id;
end; $$;

-- Set a review status. Requires only VIEW access (reviewers can flag rows).
create or replace function public.set_status(p_row_id uuid, p_status text)
returns void language plpgsql security definer set search_path = public as $$
declare v_ds uuid;
begin
  select dataset_id into v_ds from dataset_rows where id = p_row_id;
  if v_ds is null then raise exception 'Row not found'; end if;
  if not can_view_dataset(v_ds) then raise exception 'No access to this dataset'; end if;
  if p_status is not null and p_status not in ('to_review','has_question','fixed') then
    raise exception 'Invalid status value';
  end if;
  update dataset_rows set status = p_status, updated_by = auth.uid() where id = p_row_id;
end; $$;

-- List everyone who can see a dataset (owner + shares), with their level.
create or replace function public.get_collaborators(p_dataset_id uuid)
returns table(user_id uuid, email text, full_name text, permission text)
language sql security definer set search_path = public stable as $$
  select p.id, p.email, p.full_name, 'owner'::text
    from datasets d join profiles p on p.id = d.owner_id
   where d.id = p_dataset_id and can_view_dataset(p_dataset_id)
  union
  select p.id, p.email, p.full_name, s.permission
    from dataset_shares s join profiles p on p.id = s.shared_with
   where s.dataset_id = p_dataset_id and can_view_dataset(p_dataset_id);
$$;

-- ----------------------------------------------------------------------------
-- 6. THE AI OPERATION ENGINE
--    The AI only produces a small validated JSON "intent".  This function turns
--    that intent into safe, PARAMETERISED SQL (via format %L).  It never runs
--    AI-written SQL.  dry_run=true previews the effect without changing data.
-- ----------------------------------------------------------------------------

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

-- ----------------------------------------------------------------------------
-- 7. REALTIME  (so collaborators see edits & notes live)
-- ----------------------------------------------------------------------------
do $$
begin
  begin execute 'alter publication supabase_realtime add table public.dataset_rows'; exception when duplicate_object then null; when undefined_object then null; end;
  begin execute 'alter publication supabase_realtime add table public.notes';        exception when duplicate_object then null; when undefined_object then null; end;
end $$;

-- Done. Grant execute on rpcs to authenticated (usually already covered by default).
grant execute on function public.update_cell(uuid,text,text)        to authenticated;
grant execute on function public.set_status(uuid,text)              to authenticated;
grant execute on function public.get_collaborators(uuid)            to authenticated;
grant execute on function public.apply_operation(uuid,jsonb,boolean) to authenticated;

-- Owner/admin can edit the dataset's AI rules/knowledge.
create or replace function public.set_ai_rules(p_dataset_id uuid, p_content text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not can_admin_dataset(p_dataset_id) then
    raise exception 'Only the owner or an admin can change the rules';
  end if;
  update datasets set ai_rules = p_content, updated_at = now() where id = p_dataset_id;
end; $$;
grant execute on function public.set_ai_rules(uuid,text) to authenticated;

-- Distinct values of one column (with counts) — for "list the unique values of X".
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

-- ---------------------------------------------------------------------------
-- "New Item Group" generator (reproduces the Google Sheets formula) + its
-- settings. See supabase/update5.sql for the full field-by-field explanation.
-- ---------------------------------------------------------------------------
create or replace function public.set_prefix_map(
  p_dataset_id uuid,
  p_map        jsonb,
  p_fields     jsonb default null
)
returns void language plpgsql security definer set search_path = public as $$
declare v_norm jsonb;
begin
  if not can_admin_dataset(p_dataset_id) then
    raise exception 'Only the owner or an admin can change the item-group settings';
  end if;
  select coalesce(jsonb_object_agg(upper(trim(k)), v), '{}'::jsonb)
    into v_norm
    from jsonb_each_text(coalesce(p_map, '{}'::jsonb)) as e(k, v)
   where trim(k) <> '';
  update public.datasets
     set prefix_map        = v_norm,
         item_group_fields = coalesce(p_fields, item_group_fields),
         updated_at        = now()
   where id = p_dataset_id;
end; $$;
grant execute on function public.set_prefix_map(uuid, jsonb, jsonb) to authenticated;

create or replace function public.generate_item_group(
  p_dataset_id uuid,
  p_fields     jsonb,
  p_map        jsonb   default null,
  p_only_blank boolean default false,
  p_dry_run    boolean default true
) returns jsonb
language plpgsql security definer set search_path = public set statement_timeout = '180s' as $$
declare
  v_cols    text[];
  v_code    text; v_name text; v_desc text; v_tmain text; v_tsub text; v_cat text; v_target text;
  v_map     jsonb;
  v_derive  text;
  v_only    text := case when p_only_blank then ' and (f.cur = '''')' else '' end;
  v_sql     text;
  v_count   int := 0;
  v_sample  jsonb;
begin
  if not can_edit_dataset(p_dataset_id) then
    raise exception 'You need edit access to change data';
  end if;

  select array_agg(value->>'key') into v_cols
    from datasets d, jsonb_array_elements(d.columns) value where d.id = p_dataset_id;

  v_code   := nullif(trim(coalesce(p_fields->>'code','')),'');
  v_name   := coalesce(nullif(trim(coalesce(p_fields->>'name','')),''),'');
  v_desc   := coalesce(nullif(trim(coalesce(p_fields->>'description','')),''),'');
  v_tmain  := coalesce(nullif(trim(coalesce(p_fields->>'type_main','')),''),'');
  v_tsub   := coalesce(nullif(trim(coalesce(p_fields->>'type_sub','')),''),'');
  v_cat    := coalesce(nullif(trim(coalesce(p_fields->>'category','')),''),'');
  v_target := nullif(trim(coalesce(p_fields->>'target','')),'');

  if v_code is null or v_target is null then
    raise exception 'Both an Item Code column and a target (New Item Group) column are required';
  end if;
  if not (v_code   = any(v_cols)) then raise exception 'Unknown Item Code column: %', v_code; end if;
  if not (v_target = any(v_cols)) then raise exception 'Unknown target column: %', v_target; end if;
  if v_name  <> '' and not (v_name  = any(v_cols)) then raise exception 'Unknown Item Name column: %', v_name; end if;
  if v_desc  <> '' and not (v_desc  = any(v_cols)) then raise exception 'Unknown Description column: %', v_desc; end if;
  if v_tmain <> '' and not (v_tmain = any(v_cols)) then raise exception 'Unknown Type column: %', v_tmain; end if;
  if v_tsub  <> '' and not (v_tsub  = any(v_cols)) then raise exception 'Unknown sub-Type column: %', v_tsub; end if;
  if v_cat   <> '' and not (v_cat   = any(v_cols)) then raise exception 'Unknown Category column: %', v_cat; end if;

  v_map := coalesce(p_map, (select prefix_map from datasets where id = p_dataset_id), '{}'::jsonb);

  v_derive := format($f$
    from_rows as (
      select id,
        upper(trim(coalesce(data->>%L,'')))                            as code,
        upper(coalesce(data->>%L,'') || ' ' || coalesce(data->>%L,'')) as txt,
        trim(coalesce(data->>%L,''))                                   as typ,
        upper(trim(coalesce(data->>%L,'')))                            as cat,
        trim(coalesce(data->>%L,''))                                   as ksub,
        coalesce(data->>%L,'')                                         as cur
      from dataset_rows where dataset_id = %L
    ),
    tok_rows as (
      select *, coalesce(substring(code from '^[A-Z]+'),'') as tok from from_rows
    ),
    hit_rows as (
      select *, (case
        when left(code,6) = 'LMR400' then 'LMR Cable'
        when tok = 'HMOE' then (case when txt like '%%DIODE%%' then 'Overmolded Diode Matrix' else 'Overmolded electronics' end)
        when tok = 'HMMC' then 'M series Overmolded'
        when tok = '' then ''
        else coalesce((%L::jsonb)->>tok,'') end) as hit
      from tok_rows
    ),
    final_rows as (
      select id, code, cur, (case
        when typ = 'TL'  then 'tools'
        when typ <> 'FG' then ''
        else (case
          when cat like '%%BATTERY CABLE%%' then 'Battery Cables'
          when hit <> '' then hit
          when ksub = 'Harness' and (tok = '' or tok = 'HM' or left(tok,2) <> 'HM') then 'Harness'
          when cat = 'HARNESSES' and left(code,1) ~ '^[0-9]$' then 'Harness'
          when cat = 'KITS' then 'Kits'
          else '' end)
        end) as newval
      from hit_rows
    )
  $f$, v_code, v_name, v_desc, v_tmain, v_cat, v_tsub, v_target, p_dataset_id, v_map::text);

  if p_dry_run then
    v_sql := 'with ' || v_derive || format($q$
      select
        (select count(*)::int from final_rows f where f.newval is distinct from f.cur %s),
        coalesce((select jsonb_agg(x) from (
            select jsonb_build_object('code', code, 'from', cur, 'to', newval) as x
            from final_rows f where f.newval is distinct from f.cur %s
            order by code limit 25) s), '[]'::jsonb)
    $q$, v_only, v_only);
    execute v_sql into v_count, v_sample;
  else
    v_sql := 'with ' || v_derive || format($q$
      , upd as (
        update dataset_rows r
           set data = jsonb_set(r.data, array[%L], to_jsonb(f.newval)),
               updated_at = now()
          from final_rows f
         where r.id = f.id and f.newval is distinct from f.cur %s
        returning 1)
      select count(*)::int from upd
    $q$, v_target, v_only);
    execute v_sql into v_count;
    v_sample := '[]'::jsonb;
  end if;

  return jsonb_build_object('count', coalesce(v_count,0), 'sample', coalesce(v_sample,'[]'::jsonb), 'dry_run', p_dry_run);
end; $$;
grant execute on function public.generate_item_group(uuid, jsonb, jsonb, boolean, boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- Reliable delete: cascades to tens of thousands of rows under a raised
-- statement timeout, with an ownership check. See supabase/update6.sql.
-- ---------------------------------------------------------------------------
create or replace function public.delete_dataset(p_dataset_id uuid)
returns void
language plpgsql
security definer
set search_path = public
set statement_timeout = '300s'
as $$
begin
  if not is_dataset_owner(p_dataset_id) then
    raise exception 'Only the owner can delete this sheet';
  end if;
  delete from dataset_rows where dataset_id = p_dataset_id;
  delete from datasets    where id         = p_dataset_id;
end;
$$;
grant execute on function public.delete_dataset(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Generic value-map / lookup: set one column from another via a saved map
-- (e.g. New Item Prefix from New Item Group). See supabase/update7.sql.
-- ---------------------------------------------------------------------------
create or replace function public.apply_value_map(
  p_dataset_id uuid,
  p_source     text,
  p_target     text,
  p_map        jsonb,
  p_only_blank boolean default false,
  p_dry_run    boolean default true
) returns jsonb
language plpgsql security definer set search_path = public set statement_timeout = '180s' as $$
declare
  v_cols   text[];
  v_base   text;
  v_only   text := case when p_only_blank then ' and (f.cur = '''')' else '' end;
  v_sql    text;
  v_count  int := 0;
  v_sample jsonb;
begin
  if not can_edit_dataset(p_dataset_id) then
    raise exception 'You need edit access to change data';
  end if;

  select array_agg(value->>'key') into v_cols
    from datasets d, jsonb_array_elements(d.columns) value where d.id = p_dataset_id;

  if p_source is null or not (p_source = any(v_cols)) then raise exception 'Unknown source column: %', p_source; end if;
  if p_target is null or not (p_target = any(v_cols)) then raise exception 'Unknown target column: %', p_target; end if;
  if p_map is null or p_map = '{}'::jsonb then raise exception 'The lookup table is empty'; end if;

  v_base := format($f$
    m as (
      select lower(trim(k)) as k, v from jsonb_each_text(%L::jsonb) as e(k, v)
    ),
    f as (
      select r.id,
             coalesce(r.data->>%L,'') as cur,
             m.v                      as newval
      from dataset_rows r
      join m on m.k = lower(trim(coalesce(r.data->>%L,'')))
      where r.dataset_id = %L
    )
  $f$, p_map::text, p_target, p_source, p_dataset_id);

  if p_dry_run then
    v_sql := 'with ' || v_base || format($q$
      select
        (select count(*)::int from f where f.newval is distinct from f.cur %s),
        coalesce((select jsonb_agg(x) from (
            select jsonb_build_object('code', cur, 'from', cur, 'to', newval) as x
            from f where f.newval is distinct from f.cur %s
            limit 25) s), '[]'::jsonb)
    $q$, v_only, v_only);
    execute v_sql into v_count, v_sample;
  else
    v_sql := 'with ' || v_base || format($q$
      , upd as (
        update dataset_rows r
           set data = jsonb_set(r.data, array[%L], to_jsonb(f.newval)),
               updated_at = now()
          from f
         where r.id = f.id and f.newval is distinct from f.cur %s
        returning 1)
      select count(*)::int from upd
    $q$, p_target, v_only);
    execute v_sql into v_count;
    v_sample := '[]'::jsonb;
  end if;

  return jsonb_build_object('count', coalesce(v_count,0), 'sample', coalesce(v_sample,'[]'::jsonb), 'dry_run', p_dry_run);
end; $$;
grant execute on function public.apply_value_map(uuid, text, text, jsonb, boolean, boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- Reliable row count with correct NULL/"" handling (blank / not_blank / eq /
-- contains / …). See supabase/update8.sql for the condition format.
-- ---------------------------------------------------------------------------
create or replace function public.count_rows(
  p_dataset_id uuid,
  p_where      jsonb default '[]'::jsonb
) returns bigint
language plpgsql security definer set search_path = public set statement_timeout = '120s' stable as $$
declare
  v_cols  text[];
  v_sql   text;
  v_cond  jsonb;
  v_col   text; v_op text; v_val text; v_cs boolean; v_esc text;
  v_count bigint;
begin
  if not can_view_dataset(p_dataset_id) then raise exception 'No access to this dataset'; end if;

  select array_agg(c->>'key') into v_cols
    from datasets d, jsonb_array_elements(d.columns) c where d.id = p_dataset_id;

  v_sql := 'select count(*)::bigint from dataset_rows where dataset_id = ' || quote_literal(p_dataset_id::text) || '::uuid';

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

  execute v_sql into v_count;
  return coalesce(v_count, 0);
end; $$;
grant execute on function public.count_rows(uuid, jsonb) to authenticated;
