-- ============================================================================
--  UPDATE 2 — run ONCE in Supabase -> SQL Editor. Safe to re-run.
--  Adds: (1) "share with anyone signed in", (2) row-level notes support,
--        (3) AI rules/knowledge per dataset.
-- ============================================================================

-- ---- new columns on datasets -----------------------------------------------
alter table public.datasets add column if not exists public_access text; -- null | 'view' | 'edit'
alter table public.datasets add column if not exists ai_rules text;      -- rules/context the assistant follows

-- ---- row-level notes: index for fetching a row's thread --------------------
create index if not exists notes_row_idx on public.notes(row_id);

-- ---- access helpers now honor public_access --------------------------------
create or replace function public.can_view_dataset(d_id uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (select 1 from datasets where id = d_id and owner_id = auth.uid())
      or exists (select 1 from dataset_shares where dataset_id = d_id and shared_with = auth.uid())
      or exists (select 1 from datasets where id = d_id and public_access in ('view','edit'));
$$;

create or replace function public.can_edit_dataset(d_id uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (select 1 from datasets where id = d_id and owner_id = auth.uid())
      or exists (select 1 from dataset_shares where dataset_id = d_id and shared_with = auth.uid()
                 and permission in ('edit','admin'))
      or exists (select 1 from datasets where id = d_id and public_access = 'edit');
$$;

-- ---- owner/admin can edit the AI rules -------------------------------------
create or replace function public.set_ai_rules(p_dataset_id uuid, p_content text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not can_admin_dataset(p_dataset_id) then
    raise exception 'Only the owner or an admin can change the rules';
  end if;
  update datasets set ai_rules = p_content, updated_at = now() where id = p_dataset_id;
end; $$;

grant execute on function public.set_ai_rules(uuid,text) to authenticated;
