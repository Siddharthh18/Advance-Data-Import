-- ===========================================================================
-- update14.sql  —  generate_part_numbers: parent-aware suffixes
--
-- Replaces update13's row-order suffixes. Format: PREFIX-<main>-<suffix>.
--   * group  = (Item Code (w/o rev), Item Group, Item Prefix)
--   * <main> = 2600000 + global counter, +1 per NEW group by first appearance
--   * parent/base row = Revision 0 or blank.
--
--   SUFFIX, when the group HAS a parent/base row:
--     parent -> 001; every other row sorted by its Revision VALUE ascending
--     -> 002, 003 … (numeric numerically, decimals numerically, letters A=1,
--     B=2…, alphabetic-decimals by letter then decimal). Row order is only a
--     tie-breaker; the sheet is never rearranged.
--
--   SUFFIX, when the group has NO parent/base row:
--     derive the suffix straight from the Revision VALUE —
--       integer N            -> N           (10 -> 010, 20 -> 020)
--       decimal  X.Y         -> Y           (1.1 -> 001, 1.2 -> 002)
--       letter   L           -> position    (A -> 001, B -> 002)
--       letter-decimal L.Y   -> Y           (B.1 -> 001, B.2 -> 002)
--     identical values are bumped by row order so a group never has duplicates.
--
-- Validity: blank, 0, integers and numeric decimals are always eligible;
-- alphabetic (A, B, XX) and alphabetic-decimal (B.1) revisions only when the
-- full Item Code contains the word REV. Anything else, and rows missing Group
-- or Prefix, are left unchanged.
--
-- Run once in the Supabase SQL editor. Safe to re-run.
-- ===========================================================================

-- letter -> number (A=1 … Z=26, multi-letter in base 26: XX = 648)
create or replace function public.alpha_ord(p text) returns int
language sql immutable as $$
  select coalesce(sum((ascii(upper(c)) - 64) * (26 ^ (char_length(p) - idx))::numeric)::int, 0)
  from regexp_split_to_table(p, '') with ordinality as t(c, idx)
  where c ~ '[A-Za-z]';
$$;

create or replace function public.generate_part_numbers(
  p_dataset_id uuid, p_fields jsonb, p_dry_run boolean default true
) returns jsonb
language plpgsql security definer set search_path = public set statement_timeout = '180s' as $$
declare
  v_cols text[];
  v_worev text; v_item text; v_grp text; v_pfx text; v_rev text; v_target text;
  v_base constant int := 2600000;
  v_cte text; v_sql text; v_count int := 0; v_sample jsonb;
begin
  if not can_edit_dataset(p_dataset_id) then raise exception 'You need edit access to change data'; end if;
  select array_agg(c->>'key') into v_cols from datasets d, jsonb_array_elements(d.columns) c where d.id = p_dataset_id;

  v_worev  := nullif(trim(coalesce(p_fields->>'worev','')),'');
  v_item   := nullif(trim(coalesce(p_fields->>'itemcode','')),'');
  v_grp    := nullif(trim(coalesce(p_fields->>'group','')),'');
  v_pfx    := nullif(trim(coalesce(p_fields->>'prefix','')),'');
  v_rev    := nullif(trim(coalesce(p_fields->>'revision','')),'');
  v_target := nullif(trim(coalesce(p_fields->>'target','')),'');
  if v_worev is null or v_grp is null or v_pfx is null or v_rev is null or v_target is null then
    raise exception 'Need all of: Item Code (w/o rev), New Item Group, New Item Prefix, Revision, New Part Number';
  end if;
  if v_item is null then v_item := v_worev; end if;

  if not (v_worev  = any(v_cols)) then raise exception 'Unknown column: %', v_worev;  end if;
  if not (v_item   = any(v_cols)) then raise exception 'Unknown column: %', v_item;   end if;
  if not (v_grp    = any(v_cols)) then raise exception 'Unknown column: %', v_grp;    end if;
  if not (v_pfx    = any(v_cols)) then raise exception 'Unknown column: %', v_pfx;    end if;
  if not (v_rev    = any(v_cols)) then raise exception 'Unknown column: %', v_rev;    end if;
  if not (v_target = any(v_cols)) then raise exception 'Unknown column: %', v_target; end if;

  v_cte := format($cte$
    elig as (
      select id, row_index,
        nullif(trim(coalesce(data->>%L,'')),'') as grp,
        nullif(trim(coalesce(data->>%L,'')),'') as pfx,
        trim(coalesce(data->>%L,'')) as worev,
        trim(coalesce(data->>%L,'')) as rev,
        coalesce(data->>%L,'') as itemcode
      from dataset_rows where dataset_id = %L
    ),
    cls as (
      select *,
        case
          when grp is null or pfx is null then 'skip'
          when rev = '' then 'blank'
          when rev ~ '^0+$' then 'zero'
          when rev ~ '^[0-9]+$' then 'int'
          when rev ~ '^[0-9]+\.[0-9]+$' then 'dec'
          when rev ~ '^[A-Za-z]+\.[0-9]+$' and itemcode ~* '\mrev' then 'alphadec'
          when rev ~ '^[A-Za-z]+$' and itemcode ~* '\mrev' then 'alpha'
          else 'skip'
        end as kind
      from elig
    ),
    e as (
      select id, row_index, worev, grp, pfx, rev, kind,
        (kind in ('blank','zero')) as is_parent,
        case kind
          when 'blank'    then -1000000001::numeric
          when 'zero'     then -1000000000::numeric
          when 'int'      then rev::numeric
          when 'dec'      then rev::numeric
          when 'alpha'    then alpha_ord(rev)::numeric
          when 'alphadec' then alpha_ord(split_part(rev,'.',1))::numeric * 1000 + split_part(rev,'.',2)::numeric
        end as sval,
        case kind
          when 'int'      then rev::int
          when 'dec'      then split_part(rev,'.',2)::int
          when 'alpha'    then alpha_ord(rev)
          when 'alphadec' then split_part(rev,'.',2)::int
          else 1
        end as dsuf
      from cls where kind <> 'skip'
    ),
    grp_info as (
      select worev, grp, pfx, bool_or(is_parent) as has_parent, min(row_index) as grp_first
      from e group by worev, grp, pfx
    ),
    mains as (
      select worev, grp, pfx, has_parent, dense_rank() over (order by grp_first) as main
      from grp_info
    ),
    joined as (
      select e.id, e.pfx, e.sval, e.dsuf, e.row_index, m.has_parent, m.main
      from e join mains m using (worev, grp, pfx)
    ),
    ranked as (
      select *,
        row_number() over (partition by main order by sval, row_index) as prank,
        dsuf + (row_number() over (partition by main, dsuf order by row_index) - 1) as dsuf_u
      from joined
    ),
    final_rows as (
      select id,
        pfx || '-' || (%s + main)::text || '-'
          || lpad((case when has_parent then prank else dsuf_u end)::text, 3, '0') as part
      from ranked
    )
  $cte$, v_grp, v_pfx, v_worev, v_rev, v_item, p_dataset_id, v_base);

  if p_dry_run then
    v_sql := 'with ' || v_cte || $q$
      select (select count(*)::int from final_rows),
        coalesce((select jsonb_agg(x) from
          (select jsonb_build_object('to', part) as x from final_rows order by part limit 25) s),
          '[]'::jsonb)
    $q$;
    execute v_sql into v_count, v_sample;
  else
    v_sql := 'with ' || v_cte || format($q$
      , upd as (update dataset_rows r set data = jsonb_set(r.data, array[%L], to_jsonb(f.part)), updated_at = now()
                from final_rows f where r.id = f.id returning 1)
      select count(*)::int from upd $q$, v_target);
    execute v_sql into v_count; v_sample := '[]'::jsonb;
  end if;
  return jsonb_build_object('count', coalesce(v_count,0), 'sample', coalesce(v_sample,'[]'::jsonb), 'dry_run', p_dry_run);
end; $$;

grant execute on function public.alpha_ord(text) to authenticated;
grant execute on function public.generate_part_numbers(uuid, jsonb, boolean) to authenticated;
