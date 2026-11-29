-- ==============================================================================
-- BCAway Supabase Migration: v2.0 Absence Board Simplification, Moderation & Cron
-- Migration: 008_v2_absence_board_v2_and_moderation.sql
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Create Banned Users Table (Absence Board Posting/Reporting Restrictions)
-- ------------------------------------------------------------------------------
create table if not exists public.banned_users (
    user_id uuid primary key references auth.users(id) on delete cascade,
    email text not null,
    reason text,
    banned_at timestamptz not null default now()
);

create index if not exists idx_banned_users_email on public.banned_users (lower(email));

alter table public.banned_users enable row level security;

-- Read policy: Admins/service_role can read all; regular users can check only their own ban status
drop policy if exists "Allow read own ban status or admin" on public.banned_users;
create policy "Allow read own ban status or admin"
on public.banned_users
for select
to authenticated, service_role
using (
  auth.role() = 'service_role'
  or (auth.jwt() -> 'app_metadata' ->> 'is_admin') = 'true'
  or (auth.jwt() ->> 'role') = 'service_role'
  or auth.uid() = user_id
);

-- Write policy: Exclusively service_role / admins
drop policy if exists "Allow admin manage banned_users" on public.banned_users;
create policy "Allow admin manage banned_users"
on public.banned_users
for all
to authenticated, service_role
using (
  auth.role() = 'service_role'
  or (auth.jwt() -> 'app_metadata' ->> 'is_admin') = 'true'
  or (auth.jwt() ->> 'role') = 'service_role'
)
with check (
  auth.role() = 'service_role'
  or (auth.jwt() -> 'app_metadata' ->> 'is_admin') = 'true'
  or (auth.jwt() ->> 'role') = 'service_role'
);


-- ------------------------------------------------------------------------------
-- 2. Simplify public.absence_board_posts (Remove source_type & notes)
-- ------------------------------------------------------------------------------
alter table public.absence_board_posts
  drop column if exists source_type,
  drop column if exists notes;

-- Clean up any legacy today/past or duplicate rows before adding strict uniqueness
delete from public.absence_board_posts
where target_date <= (now() at time zone 'America/New_York')::date;

delete from public.absence_board_posts a
using public.absence_board_posts b
where a.ctid < b.ctid
  and lower(trim(a.teacher_name)) = lower(trim(b.teacher_name))
  and a.target_date = b.target_date
  and a.status = 'active'
  and b.status = 'active';

-- Enforce 1 active entry per teacher per day (regardless of periods)
create unique index if not exists idx_absence_board_unique_teacher_name_date
  on public.absence_board_posts (lower(trim(teacher_name)), target_date)
  where (status = 'active');

create unique index if not exists idx_absence_board_unique_teacher_id_date
  on public.absence_board_posts (teacher_id, target_date)
  where (teacher_id is not null and status = 'active');


-- ------------------------------------------------------------------------------
-- 3. Tighten RLS on public.absence_board_posts
--    - No user deletes or updates (even author cannot delete/edit)
--    - Cannot create for today or past dates
--    - Banned users cannot insert
-- ------------------------------------------------------------------------------
drop policy if exists "Allow authorized users to insert board posts" on public.absence_board_posts;
create policy "Allow authorized users to insert board posts"
on public.absence_board_posts
for insert
to authenticated
with check (
  auth.uid() = submitted_by
  and (
    lower(coalesce(auth.jwt() ->> 'email', '')) like '%@bergen.org'
    or lower(coalesce(auth.jwt() ->> 'email', '')) like '%@bcaway.app'
  )
  and target_date > (now() at time zone 'America/New_York')::date
  and not exists (
    select 1 from public.banned_users b where b.user_id = auth.uid()
  )
);

drop policy if exists "Allow author or admin update board posts" on public.absence_board_posts;
drop policy if exists "Allow admin update board posts" on public.absence_board_posts;
create policy "Allow admin update board posts"
on public.absence_board_posts
for update
to authenticated, service_role
using (
  auth.role() = 'service_role'
  or (auth.jwt() -> 'app_metadata' ->> 'is_admin') = 'true'
  or (auth.jwt() ->> 'role') = 'service_role'
)
with check (
  auth.role() = 'service_role'
  or (auth.jwt() -> 'app_metadata' ->> 'is_admin') = 'true'
  or (auth.jwt() ->> 'role') = 'service_role'
);

drop policy if exists "Allow author or admin delete board posts" on public.absence_board_posts;
drop policy if exists "Allow admin delete board posts" on public.absence_board_posts;
create policy "Allow admin delete board posts"
on public.absence_board_posts
for delete
to authenticated, service_role
using (
  auth.role() = 'service_role'
  or (auth.jwt() -> 'app_metadata' ->> 'is_admin') = 'true'
  or (auth.jwt() ->> 'role') = 'service_role'
);


-- ------------------------------------------------------------------------------
-- 4. Update public.absence_board_reports for Delete / Change Periods Requests
-- ------------------------------------------------------------------------------
-- Remove auto-hide trigger so reports go to Admin App queue for review
drop trigger if exists on_board_report_change on public.absence_board_reports;
drop function if exists public.handle_board_report();

alter table public.absence_board_reports
  alter column reason drop not null;

alter table public.absence_board_reports
  add column if not exists report_type text not null default 'delete'
    check (report_type in ('delete', 'change_periods')),
  add column if not exists suggested_periods text,
  add column if not exists status text not null default 'pending'
    check (status in ('pending', 'resolved', 'dismissed')),
  add column if not exists resolved_at timestamptz;

alter table public.absence_board_reports
  drop constraint if exists absence_board_reports_post_id_user_id_key;

create unique index if not exists idx_board_reports_pending_unique
  on public.absence_board_reports (post_id, user_id)
  where (status = 'pending');

create index if not exists idx_board_reports_status
  on public.absence_board_reports (status);

-- Ensure banned users cannot file reports, and regular users cannot read reports
drop policy if exists "Users can report posts" on public.absence_board_reports;
create policy "Users can report posts"
on public.absence_board_reports
for insert
to authenticated
with check (
  auth.uid() = user_id
  and (
    lower(coalesce(auth.jwt() ->> 'email', '')) like '%@bergen.org'
    or lower(coalesce(auth.jwt() ->> 'email', '')) like '%@bcaway.app'
  )
  and not exists (
    select 1 from public.banned_users b where b.user_id = auth.uid()
  )
);

drop policy if exists "Admin manage reports" on public.absence_board_reports;
create policy "Admin manage reports"
on public.absence_board_reports
for all
to authenticated, service_role
using (
  auth.role() = 'service_role'
  or (auth.jwt() -> 'app_metadata' ->> 'is_admin') = 'true'
  or (auth.jwt() ->> 'role') = 'service_role'
)
with check (
  auth.role() = 'service_role'
  or (auth.jwt() -> 'app_metadata' ->> 'is_admin') = 'true'
  or (auth.jwt() ->> 'role') = 'service_role'
);


-- ------------------------------------------------------------------------------
-- 5. Twice-Daily Cleanup Function (12:00 AM & 12:00 PM America/New_York)
--    Promptly deletes any board absences whose date has arrived (<= today NY)
-- ------------------------------------------------------------------------------
create or replace function public.cleanup_arrived_board_posts()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  deleted_count integer;
  today_ny date;
begin
  today_ny := (now() at time zone 'America/New_York')::date;
  delete from public.absence_board_posts
  where target_date <= today_ny;
  get diagnostics deleted_count = row_count;
  return deleted_count;
end;
$$;

-- Schedule via pg_cron if available on Supabase instance:
-- Runs at UTC hours 4, 5, 16, 17 and executes cleanup specifically when ET hour is 0 (12am) or 12 (12pm)
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    execute $unsched$
      do $inner$
      begin
        if exists (select 1 from cron.job where jobname = 'bcaway-cleanup-board-midnight-noon-et') then
          perform cron.unschedule('bcaway-cleanup-board-midnight-noon-et');
        end if;
      end $inner$;
    $unsched$;
    execute $sched$
      select cron.schedule(
        'bcaway-cleanup-board-midnight-noon-et',
        '0 4,5,16,17 * * *',
        $cron$select case when extract(hour from (now() at time zone 'America/New_York')) in (0, 12) then public.cleanup_arrived_board_posts() else 0 end;$cron$
      );
    $sched$;
  end if;
exception
  when others then
    raise notice 'pg_cron scheduling skipped (%). Cleanup function public.cleanup_arrived_board_posts() is still available.', sqlerrm;
end $$;


-- ------------------------------------------------------------------------------
-- 6. Realtime Publication Additions
-- ------------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'banned_users'
  ) then
    alter publication supabase_realtime add table public.banned_users;
  end if;
end $$;
