-- Grace.AI — community access rules
-- Applied to the live project. Groups are visible only to members, joining
-- requires the invite code, and display names are shared only inside a group.

-- Group rows, including invite codes, are readable only by the creator or a member.
drop policy if exists "Anyone can read groups" on public.groups;
drop policy if exists "Members read their groups" on public.groups;
create policy "Members read their groups"
  on public.groups for select
  using (
    created_by = auth.uid()
    or id in (select public.user_group_ids(auth.uid()))
  );

-- Direct inserts into group_members let a signed-in user join any group id.
-- Create and join now go through the functions below.
drop policy if exists "Users can join groups" on public.group_members;

create or replace function public.create_grace_group(p_name text, p_description text)
returns public.groups
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_name text := trim(coalesce(p_name, ''));
  v_description text := trim(coalesce(p_description, ''));
  v_chars text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_code text;
  v_group public.groups;
  v_attempt integer := 0;
begin
  if v_user is null then
    raise exception 'Sign in to create a group';
  end if;
  if v_name = '' or char_length(v_name) > 60 then
    raise exception 'Enter a group name of 60 characters or fewer';
  end if;
  if char_length(v_description) > 200 then
    raise exception 'Keep the description under 200 characters';
  end if;

  loop
    v_attempt := v_attempt + 1;
    v_code := '';
    for i in 1..6 loop
      v_code := v_code || substr(v_chars, 1 + floor(random() * length(v_chars))::int, 1);
    end loop;
    begin
      insert into public.groups (name, description, invite_code, created_by)
      values (v_name, v_description, v_code, v_user)
      returning * into v_group;
      exit;
    exception when unique_violation then
      if v_attempt >= 8 then
        raise;
      end if;
    end;
  end loop;

  insert into public.group_members (group_id, user_id, role)
  values (v_group.id, v_user, 'leader');

  return v_group;
end;
$$;

create or replace function public.join_group_by_code(p_code text)
returns public.groups
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_code text := upper(trim(coalesce(p_code, '')));
  v_group public.groups;
begin
  if v_user is null then
    raise exception 'Sign in to join a group';
  end if;
  if char_length(v_code) <> 6 then
    raise exception 'Invalid invite code';
  end if;

  select * into v_group
  from public.groups
  where invite_code = v_code;

  if v_group.id is null then
    raise exception 'Invalid invite code';
  end if;

  if exists (
    select 1 from public.group_members
    where group_id = v_group.id and user_id = v_user
  ) then
    raise exception 'You are already in this group';
  end if;

  insert into public.group_members (group_id, user_id, role)
  values (v_group.id, v_user, 'member');

  return v_group;
end;
$$;

-- Display names for people who share a group with the caller.
-- The profiles table itself stays private, so plan and billing fields are not exposed.
create or replace function public.display_names_for(ids uuid[])
returns table (id uuid, display_name text)
language sql
stable
security definer
set search_path = public
as $$
  select p.id, p.display_name
  from public.profiles p
  where p.id = any(ids)
    and (
      p.id = auth.uid()
      or exists (
        select 1
        from public.group_members mine
        join public.group_members theirs on theirs.group_id = mine.group_id
        where mine.user_id = auth.uid()
          and theirs.user_id = p.id
      )
    );
$$;

-- Feed reads go through this view so an anonymous prayer does not reveal the author
-- to other members. The author still sees their own user id.
drop view if exists public.activity_feed_visible;
create view public.activity_feed_visible
with (security_invoker = false) as
select
  f.id,
  case
    when f.is_anonymous and f.user_id is distinct from auth.uid() then null
    else f.user_id
  end as user_id,
  (f.user_id = auth.uid()) as is_mine,
  f.group_id,
  f.activity_type,
  f.content,
  f.created_at,
  f.image_url,
  f.is_anonymous,
  f.is_answered
from public.activity_feed f
where auth.uid() is not null
  and f.group_id in (select public.user_group_ids(auth.uid()));

revoke select on public.activity_feed from anon, authenticated;
grant select on public.activity_feed_visible to authenticated;

-- Leaders can read devotional dates for people in their groups, for the stats panel.
drop policy if exists "Leaders read member devotional views" on public.devotional_views;
create policy "Leaders read member devotional views"
  on public.devotional_views for select
  using (
    exists (
      select 1
      from public.group_members leader
      join public.group_members member on member.group_id = leader.group_id
      where leader.user_id = auth.uid()
        and leader.role = 'leader'
        and member.user_id = devotional_views.user_id
    )
  );

-- Reading plans can be created only by a leader of that group.
drop policy if exists "Leaders create plans" on public.reading_plans;
create policy "Leaders create plans"
  on public.reading_plans for insert
  with check (
    auth.uid() = created_by
    and exists (
      select 1 from public.group_members
      where group_id = reading_plans.group_id
        and user_id = auth.uid()
        and role = 'leader'
    )
  );

drop policy if exists "Users mark own progress" on public.reading_progress;
create policy "Users mark own progress"
  on public.reading_progress for insert
  with check (
    auth.uid() = user_id
    and plan_id in (
      select id from public.reading_plans
      where group_id in (select public.user_group_ids(auth.uid()))
    )
  );

-- Reaction policies cannot read activity_feed directly after table SELECT is revoked.
create or replace function public.activity_in_my_groups(p_activity_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.activity_feed f
    where f.id = p_activity_id
      and f.group_id in (select public.user_group_ids(auth.uid()))
  );
$$;

drop policy if exists "Members read reactions" on public.reactions;
create policy "Members read reactions"
  on public.reactions for select
  using (public.activity_in_my_groups(activity_id));

drop policy if exists "Users add reactions" on public.reactions;
create policy "Users add reactions"
  on public.reactions for insert
  with check (
    auth.uid() = user_id
    and public.activity_in_my_groups(activity_id)
  );

drop policy if exists "Users update own activities" on public.activity_feed;
create policy "Users update own activities"
  on public.activity_feed for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create or replace function public.protect_profile_billing()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if auth.uid() is not null then
    new.plan := old.plan;
    new.stripe_customer_id := old.stripe_customer_id;
    new.stripe_subscription_id := old.stripe_subscription_id;
    new.id := old.id;
  end if;
  return new;
end;
$$;

drop trigger if exists protect_profile_billing on public.profiles;
create trigger protect_profile_billing
  before update on public.profiles
  for each row execute function public.protect_profile_billing();

create or replace function public.protect_activity_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if auth.uid() is not null then
    if new.user_id is distinct from old.user_id
       or new.group_id is distinct from old.group_id
       or new.activity_type is distinct from old.activity_type
       or new.content is distinct from old.content
       or new.image_url is distinct from old.image_url
       or new.is_anonymous is distinct from old.is_anonymous
       or new.created_at is distinct from old.created_at then
      raise exception 'Only the answered status can be changed';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists protect_activity_update on public.activity_feed;
create trigger protect_activity_update
  before update on public.activity_feed
  for each row execute function public.protect_activity_update();

-- Community photos stay readable by URL, and uploads must stay in the user's folder.
update storage.buckets
set public = true
where id = 'community-photos';

drop policy if exists "community-photos 1w2b3z9_0" on storage.objects;
drop policy if exists "Users upload own community photos" on storage.objects;
create policy "Users upload own community photos"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'community-photos'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

revoke all on function public.create_grace_group(text, text) from public, anon;
revoke all on function public.join_group_by_code(text) from public, anon;
revoke all on function public.display_names_for(uuid[]) from public, anon;
revoke all on function public.activity_in_my_groups(uuid) from public, anon;
grant execute on function public.create_grace_group(text, text) to authenticated;
grant execute on function public.join_group_by_code(text) to authenticated;
grant execute on function public.display_names_for(uuid[]) to authenticated;
grant execute on function public.activity_in_my_groups(uuid) to authenticated;

revoke execute on function public.user_group_ids(uuid) from public, anon;
grant execute on function public.user_group_ids(uuid) to authenticated;

revoke all on function public.protect_profile_billing() from public, anon, authenticated;
revoke all on function public.protect_activity_update() from public, anon, authenticated;

-- Updates need to read the row id. user_id stays unreadable on the table itself.
grant select (id, group_id, activity_type, content, created_at, image_url, is_anonymous, is_answered)
  on public.activity_feed to authenticated;

create or replace function public.activity_is_mine(p_activity_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.activity_feed f
    where f.id = p_activity_id
      and f.user_id = auth.uid()
  );
$$;

drop policy if exists "Users update own activities" on public.activity_feed;
create policy "Users update own activities"
  on public.activity_feed for update
  using (public.activity_is_mine(id))
  with check (public.activity_is_mine(id));

revoke all on function public.activity_is_mine(uuid) from public, anon;
grant execute on function public.activity_is_mine(uuid) to authenticated;

drop policy if exists "Authenticated users create groups" on public.groups;
revoke select on public.groups from anon;
