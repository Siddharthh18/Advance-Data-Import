-- ===========================================================================
-- update6.sql  —  reliable dataset delete (no statement-timeout on big sheets)
--
-- Deleting a dataset cascades to every row in dataset_rows. On an 82k-row sheet
-- that takes longer than the 8-second statement timeout the browser client runs
-- under, so the delete failed with "canceling statement due to statement
-- timeout". This moves the delete into a SECURITY DEFINER function that raises
-- the timeout and still checks that the caller owns the dataset.
--
-- Run once in the Supabase SQL editor. Safe to re-run.
-- ===========================================================================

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

  -- delete the big child table first, then the dataset (its FKs cascade the
  -- small children: notes, shares, invites, prompt log)
  delete from dataset_rows where dataset_id = p_dataset_id;
  delete from datasets    where id         = p_dataset_id;
end;
$$;

grant execute on function public.delete_dataset(uuid) to authenticated;
