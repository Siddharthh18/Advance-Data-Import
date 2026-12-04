-- ===========================================================================
-- update13.sql  —  rewrite generate_part_numbers to the SINGLE-PASS spec
--
-- New rule (replaces the old two-pass base/revision logic). For every row where
-- BOTH New Item Group and New Item Prefix have a value AND the Revision is
-- "valid", produce:   PREFIX-<main>-<suffix>   e.g. HAR-2600001-001
--
--   * group key   = (Item Code (w/o rev), Item Group, Item Prefix), exact match
--   * <main>      = 2600000 + a GLOBAL counter that increases by 1 per NEW group,
--                   in the order each group's FIRST eligible row appears
--   * <suffix>    = 001, 002, 003 … by the row's position WITHIN its group
--                   (original row order — NOT the Revision value)
--   * no Revision-0 / base row is required; the first row of a group gets 001
--     whatever its revision.
--
-- Valid revisions: blank, 0, integers, numeric decimals (1.1), alphabetic
-- decimals (B.1). A purely alphabetic revision (A, B, C, XX) counts ONLY when
-- the full Item Code contains the word REV; otherwise that row is left
-- unchanged. Rows without Group or Prefix are left unchanged.
--
-- Run once in the Supabase SQL editor. Safe to re-run.
-- ===========================================================================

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
  -- the full Item Code is only used to validate alphabetic revisions; if we
  -- can't find it, fall back to the w/o-rev code so generation still runs.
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
    valid as (
      select *,
        case
          when grp is null or pfx is null then false       -- must have group + prefix
          when rev = '' then true                           -- blank
          when rev ~ '^[0-9]+$' then true                   -- integer incl 0
          when rev ~ '^[0-9]+\.[0-9]+$' then true           -- numeric decimal 1.1
          when rev ~ '^[A-Za-z]+\.[0-9]+$' then true        -- alphabetic decimal B.1
          when rev ~ '^[A-Za-z]+$' and itemcode ~* '\mrev' then true  -- A/B/XX only if Item Code has REV
          else false
        end as ok
      from elig
    ),
    eligible as (select * from valid where ok),
    g as (
      select id, pfx,
        min(row_index) over (partition by worev, grp, pfx)                      as grp_first,
        row_number()   over (partition by worev, grp, pfx order by row_index)   as seq
      from eligible
    ),
    m as (
      select id, pfx, seq, dense_rank() over (order by grp_first) as main
      from g
    ),
    final_rows as (
      select id, pfx || '-' || (%s + main)::text || '-' || lpad(seq::text, 3, '0') as part
      from m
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

grant execute on function public.generate_part_numbers(uuid, jsonb, boolean) to authenticated;
