-- Grace.AI — daily AI usage limits
-- Tracks how many chat messages / study generations each user has used per day.
-- Only the Netlify functions (service role) can read or change it.

create table if not exists public.ai_usage (
  user_id    uuid not null references auth.users(id) on delete cascade,
  usage_date date not null,
  kind       text not null check (kind in ('chat', 'study')),
  count      integer not null default 0,
  primary key (user_id, usage_date, kind)
);

alter table public.ai_usage enable row level security;
-- No policies on purpose: browsers (anon/authenticated) can't touch this table.

-- Uses one unit of today's allowance. Returns the new count, or -1 if the limit is reached.
-- "Today" is Central Time, so limits reset at midnight Central.
create or replace function public.consume_ai_quota(p_user_id uuid, p_kind text, p_limit integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  insert into public.ai_usage as u (user_id, usage_date, kind, count)
  values (p_user_id, (now() at time zone 'America/Chicago')::date, p_kind, 1)
  on conflict (user_id, usage_date, kind)
  do update set count = u.count + 1
  where u.count < p_limit
  returning u.count into v_count;

  return coalesce(v_count, -1);
end;
$$;

-- Gives back one unit when the AI request failed.
create or replace function public.refund_ai_quota(p_user_id uuid, p_kind text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.ai_usage
  set count = greatest(count - 1, 0)
  where user_id = p_user_id
    and usage_date = (now() at time zone 'America/Chicago')::date
    and kind = p_kind;
end;
$$;

revoke all on function public.consume_ai_quota(uuid, text, integer) from public, anon, authenticated;
revoke all on function public.refund_ai_quota(uuid, text) from public, anon, authenticated;
grant execute on function public.consume_ai_quota(uuid, text, integer) to service_role;
grant execute on function public.refund_ai_quota(uuid, text) to service_role;
