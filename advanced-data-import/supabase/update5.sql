-- ===========================================================================
-- update5.sql  —  "New Item Group" generator (your Google Sheets formula,
--                 made universal and re-runnable over the whole dataset)
--
-- Run this once in the Supabase SQL editor on an EXISTING install (after the
-- earlier update*.sql files). It is additive and safe to run again.
--
-- What it adds:
--   • datasets.prefix_map         jsonb  — the 'FG Prefix' lookup (PREFIX -> group)
--   • datasets.item_group_fields  jsonb  — which column plays each role
--   • set_prefix_map(...)                — save the lookup + field mapping (admin)
--   • generate_item_group(...)           — compute the group for every row
--
-- The generator reproduces your formula exactly:
--   code = UPPER(TRIM(Item Code));  tok = leading A–Z letters of code
--   txt  = UPPER(Item Name & " " & Description);  typ = Type(RM/FG/..);
--   cat  = UPPER(TRIM(Category));   ksub = the plain "Type" column
--   hit  = LMR400 -> "LMR Cable"
--          tok=HMOE -> txt has DIODE ? "Overmolded Diode Matrix" : "Overmolded electronics"
--          tok=HMMC -> "M series Overmolded"
--          tok="" -> ""   else prefix_map[tok]            (your 'FG Prefix' XLOOKUP)
--   group = typ=TL -> "tools"
--           typ<>FG -> ""
--           else  cat has "BATTERY CABLE" -> "Battery Cables"
--                 hit<>"" -> hit
--                 ksub="Harness" AND (tok="" OR tok="HM" OR tok not starting "HM") -> "Harness"
--                 cat="HARNESSES" AND code starts with a digit -> "Harness"
--                 cat="KITS" -> "Kits"
--                 else ""
-- ===========================================================================

alter table public.datasets add column if not exists prefix_map        jsonb not null default '{}'::jsonb;
alter table public.datasets add column if not exists item_group_fields jsonb not null default '{}'::jsonb;

-- ---------------------------------------------------------------------------
-- Save the lookup table + the role->column mapping. Owner/admin only.
-- p_map keys are upper-cased here so lookups (tok is already upper) always hit.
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

  -- upper-case every prefix key, trim it, drop blanks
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

-- ---------------------------------------------------------------------------
-- Compute the item group for every row.
--   p_fields  {code,name,description,type_main,type_sub,category,target}
--             (code + target required; the rest optional — missing = treated blank)
--   p_map     the PREFIX->group lookup; null => use the saved datasets.prefix_map
--   p_only_blank  true => only fill rows whose target is currently empty
--   p_dry_run true  => returns {count, sample:[{code,from,to}], dry_run:true}
--             false => applies, returns {count, sample:[], dry_run:false}
-- ---------------------------------------------------------------------------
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
  v_onlyd   text := case when p_only_blank then ' and (cur = '''')'   else '' end;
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
  -- any optional role that IS provided must point at a real column
  if v_name  <> '' and not (v_name  = any(v_cols)) then raise exception 'Unknown Item Name column: %', v_name; end if;
  if v_desc  <> '' and not (v_desc  = any(v_cols)) then raise exception 'Unknown Description column: %', v_desc; end if;
  if v_tmain <> '' and not (v_tmain = any(v_cols)) then raise exception 'Unknown Type column: %', v_tmain; end if;
  if v_tsub  <> '' and not (v_tsub  = any(v_cols)) then raise exception 'Unknown sub-Type column: %', v_tsub; end if;
  if v_cat   <> '' and not (v_cat   = any(v_cols)) then raise exception 'Unknown Category column: %', v_cat; end if;

  v_map := coalesce(p_map, (select prefix_map from datasets where id = p_dataset_id), '{}'::jsonb);

  -- The per-row derivation, built once and reused by preview & apply.
  -- %L args, in order: code, name, desc, tmain, cat, tsub, target, dataset_id, map
  v_derive := format($f$
    from_rows as (
      select id,
        upper(trim(coalesce(data->>%L,'')))                                  as code,
        upper(coalesce(data->>%L,'') || ' ' || coalesce(data->>%L,''))       as txt,
        trim(coalesce(data->>%L,''))                                         as typ,
        upper(trim(coalesce(data->>%L,'')))                                  as cat,
        trim(coalesce(data->>%L,''))                                         as ksub,
        coalesce(data->>%L,'')                                               as cur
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
