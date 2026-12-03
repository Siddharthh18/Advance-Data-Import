-- ===========================================================================
-- update7.sql  —  value-map / lookup action (e.g. New Item Prefix from Item Group)
--
-- Your "Item Group | Current Prefix | New Prefix" table drives TWO fills from
-- one paste:
--   • Current Prefix -> Item Group   = the New Item Group generator (update5)
--   • Item Group    -> New Prefix     = this: fill New Item Prefix from the group
--
-- This adds a generic lookup that sets one column from another column's value
-- via a saved map. The assistant uses it so a request like "match the item group
-- and set the new prefix" runs as ONE tiny action instead of 19 set-value steps.
--
-- Run once in the Supabase SQL editor. Safe to re-run.
-- ===========================================================================

alter table public.datasets add column if not exists group_prefix_map  jsonb not null default '{}'::jsonb; -- Item Group -> New Prefix
alter table public.datasets add column if not exists prefix_table_text  text; -- the raw pasted table, so the panel reloads exactly what you typed

-- Set target = map[source] for every row (case/space-insensitive key match).
--   p_source / p_target : column keys
--   p_map               : { "<source value>": "<target value>" }
--   p_only_blank        : only fill rows whose target is currently empty
--   p_dry_run true  -> {count, sample:[{code,from,to}], dry_run:true}
--           false -> applies, {count, sample:[], dry_run:false}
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

  -- rows joined to the normalized map; %L args: map, source, target, dataset_id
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
