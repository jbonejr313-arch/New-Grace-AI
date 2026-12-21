-- Grace.AI — security hardening (applied 2026-12-21)
-- Fixes from Supabase's security advisor.

-- user_group_ids powers every community RLS policy, so anon/authenticated must keep
-- EXECUTE. It now only answers for the caller (policies always pass auth.uid()),
-- so it can no longer be used to look up someone else's groups via /rest/v1/rpc.
create or replace function public.user_group_ids(uid uuid)
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select group_id from public.group_members
  where user_id = uid
    and uid = auth.uid();
$$;

-- Signup trigger: pinned search_path, and no longer callable through the API.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id) values (new.id);
  return new;
end;
$$;

revoke execute on function public.handle_new_user() from public, anon, authenticated;
grant execute on function public.handle_new_user() to supabase_auth_admin;
