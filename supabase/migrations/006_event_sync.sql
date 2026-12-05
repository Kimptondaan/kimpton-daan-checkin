-- 006_event_sync.sql
-- Additive, server-only invalidation versions and private Realtime Broadcast hints.
-- Apply after 001-005. No attendance, profile, department, network, or announcement
-- history is deleted or rewritten by this migration.

begin;

-- Each topic has independent, transaction-serialized counters for each data
-- domain. An upsert locks the topic row, so concurrent commits cannot lose a bump.
create table if not exists public.attendance_sync_versions (
  topic text primary key,
  metadata bigint not null default 0 check (metadata >= 0),
  attendance bigint not null default 0 check (attendance >= 0),
  network bigint not null default 0 check (network >= 0),
  announcement bigint not null default 0 check (announcement >= 0),
  updated_at timestamptz not null default clock_timestamp(),
  constraint attendance_sync_versions_topic_check check (
    topic ~ '^attendance:(all|shared|user:[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}|department:[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})$'
  )
);

alter table public.attendance_sync_versions enable row level security;
revoke all on public.attendance_sync_versions from public, anon, authenticated, service_role;

-- Internal helper: bump only the selected counter, then best-effort send a
-- two-field hint. A Broadcast failure is caught after the counter update so it
-- cannot roll back an already accepted punch or configuration write.
create or replace function public.attendance_sync_publish(
  p_topic text,
  p_scope text
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  next_version bigint;
begin
  if p_scope not in ('metadata', 'attendance', 'network', 'announcement') then
    raise exception using errcode = '22023', message = 'Invalid sync scope';
  end if;
  if p_topic is null or p_topic !~ '^attendance:(all|shared|user:[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}|department:[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})$' then
    raise exception using errcode = '22023', message = 'Invalid sync topic';
  end if;
  if (p_topic = 'attendance:shared' and p_scope not in ('network', 'announcement'))
    or (p_topic <> 'attendance:shared' and p_scope in ('network', 'announcement')) then
    raise exception using errcode = '22023', message = 'Invalid sync topic/scope pair';
  end if;

  insert into public.attendance_sync_versions (
    topic, metadata, attendance, network, announcement, updated_at
  ) values (
    p_topic,
    case when p_scope = 'metadata' then 1 else 0 end,
    case when p_scope = 'attendance' then 1 else 0 end,
    case when p_scope = 'network' then 1 else 0 end,
    case when p_scope = 'announcement' then 1 else 0 end,
    clock_timestamp()
  )
  on conflict (topic) do update set
    metadata = public.attendance_sync_versions.metadata + case when p_scope = 'metadata' then 1 else 0 end,
    attendance = public.attendance_sync_versions.attendance + case when p_scope = 'attendance' then 1 else 0 end,
    network = public.attendance_sync_versions.network + case when p_scope = 'network' then 1 else 0 end,
    announcement = public.attendance_sync_versions.announcement + case when p_scope = 'announcement' then 1 else 0 end,
    updated_at = clock_timestamp()
  returning case p_scope
    when 'metadata' then metadata
    when 'attendance' then attendance
    when 'network' then network
    else announcement
  end into next_version;

  begin
    perform realtime.send(
      jsonb_build_object('scope', p_scope, 'version', next_version::text),
      'changed',
      p_topic,
      true
    );
  exception when others then
    -- Reconciliation uses the persisted version on focus/reconnect. Do not let
    -- a transient Realtime failure undo the database transaction.
    raise warning 'attendance sync Broadcast failed (SQLSTATE %)', SQLSTATE;
  end;
end;
$$;

revoke all on function public.attendance_sync_publish(text, text)
  from public, anon, authenticated, service_role;

-- The backend passes the UUID it freshly resolved from the verified session.
-- This RPC is explicitly service-role-only and rechecks the active profile in DB.
create or replace function public.attendance_sync_state(p_actor_uuid uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  actor public.profiles;
  actor_channels text[];
  state_versions jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'Service role required';
  end if;
  if p_actor_uuid is null then
    raise exception using errcode = '22023', message = 'Actor UUID required';
  end if;

  select p.* into actor
  from public.profiles p
  where p.id = p_actor_uuid
    and p.is_active = true;
  if not found then
    raise exception using errcode = '42501', message = 'Active profile required';
  end if;

  actor_channels := array['attendance:user:' || actor.id::text];
  if actor.role = 'manager' and actor.department_id is not null then
    actor_channels := array_append(
      actor_channels, 'attendance:department:' || actor.department_id::text
    );
  elsif actor.role in ('admin', 'hr', 'it') then
    actor_channels := array_append(actor_channels, 'attendance:all');
  end if;
  actor_channels := array_append(actor_channels, 'attendance:shared');

  -- Keep every applicable per-topic counter in each domain signature. Taking a
  -- MAX across unrelated topics can miss changes; these signatures cannot.
  select jsonb_build_object(
    'metadata', coalesce(string_agg(topic || '=' || metadata_version::text, '|' order by topic), ''),
    'attendance', coalesce(string_agg(topic || '=' || attendance_version::text, '|' order by topic), ''),
    'network', coalesce(string_agg(topic || '=' || network_version::text, '|' order by topic), ''),
    'announcement', coalesce(string_agg(topic || '=' || announcement_version::text, '|' order by topic), '')
  )
  into state_versions
  from (
    select requested.topic,
      coalesce(v.metadata, 0) as metadata_version,
      coalesce(v.attendance, 0) as attendance_version,
      coalesce(v.network, 0) as network_version,
      coalesce(v.announcement, 0) as announcement_version
    from unnest(actor_channels) as requested(topic)
    left join public.attendance_sync_versions v using (topic)
  ) counters;

  return jsonb_build_object(
    'ready', true,
    'scope', actor.role::text || ':' || coalesce(actor.department_id::text, 'none') || ':' || actor.id::text,
    'versions', state_versions,
    'channels', actor_channels
  );
end;
$$;

revoke all on function public.attendance_sync_state(uuid)
  from public, anon, authenticated;
grant execute on function public.attendance_sync_state(uuid) to service_role;

-- Private reads are limited to active profiles and the exact topic set derived
-- from current DB roles. Unknown attendance topics fail closed. No client INSERT
-- policy or INSERT grant is created; sending is performed by realtime.send above.
alter table realtime.messages enable row level security;
drop policy if exists "Active profiles can read scoped attendance sync broadcasts" on realtime.messages;
create policy "Active profiles can read scoped attendance sync broadcasts"
on realtime.messages
for select
to authenticated
using (
  extension = 'broadcast'
  and exists (
    select 1
    from public.current_profile() actor
    where actor.id = auth.uid()
      and actor.is_active = true
      and case
        when realtime.topic() = 'attendance:shared' then true
        when realtime.topic() = 'attendance:all' then actor.role in ('admin', 'hr', 'it')
        when realtime.topic() = 'attendance:user:' || actor.id::text then true
        when actor.role = 'manager'
          and actor.department_id is not null
          and realtime.topic() = 'attendance:department:' || actor.department_id::text then true
        else false
        end
  )
);

-- PostgreSQL combines permissive SELECT policies with OR. This restrictive
-- fence ensures an unrelated pre-existing broad policy cannot widen access to
-- attendance:* topics, while leaving unrelated Realtime topics unchanged.
drop policy if exists "Attendance sync scope cannot be widened" on realtime.messages;
create policy "Attendance sync scope cannot be widened"
on realtime.messages
as restrictive
for select
to authenticated
using (
  realtime.topic() not like 'attendance:%'
  or (
    extension = 'broadcast'
    and exists (
      select 1
      from public.current_profile() actor
      where actor.id = auth.uid()
        and actor.is_active = true
        and case
          when realtime.topic() = 'attendance:shared' then true
          when realtime.topic() = 'attendance:all' then actor.role in ('admin', 'hr', 'it')
          when realtime.topic() = 'attendance:user:' || actor.id::text then true
          when actor.role = 'manager'
            and actor.department_id is not null
            and realtime.topic() = 'attendance:department:' || actor.department_id::text then true
          else false
        end
    )
  )
);

-- Do not grant clients a way to send through realtime.messages. Existing read
-- grants and policies are otherwise left intact.
revoke insert on table realtime.messages from public, anon, authenticated;

create or replace function public.attendance_sync_profile_trigger()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  profile_uuid uuid;
  old_department_uuid uuid;
  new_department_uuid uuid;
  metadata_changed boolean := true;
  attendance_changed boolean := true;
  target_topic text;
  routed_topics text[];
begin
  if tg_op = 'INSERT' then
    profile_uuid := new.id;
    new_department_uuid := new.department_id;
  elsif tg_op = 'DELETE' then
    profile_uuid := old.id;
    old_department_uuid := old.department_id;
  else
    profile_uuid := new.id;
    old_department_uuid := old.department_id;
    new_department_uuid := new.department_id;
    metadata_changed := new.employee_no is distinct from old.employee_no
      or new.full_name is distinct from old.full_name
      or new.department_id is distinct from old.department_id
      or new.job_title is distinct from old.job_title
      or new.role is distinct from old.role
      or new.is_active is distinct from old.is_active;
    attendance_changed := new.department_id is distinct from old.department_id
      or new.role is distinct from old.role
      or new.is_active is distinct from old.is_active;
    if not metadata_changed then
      return new;
    end if;
  end if;

  routed_topics := array[
    'attendance:user:' || profile_uuid::text,
    case when old_department_uuid is not null
      then 'attendance:department:' || old_department_uuid::text end,
    case when new_department_uuid is not null
      then 'attendance:department:' || new_department_uuid::text end,
    'attendance:all'
  ];

  for target_topic in
    select distinct route.topic
    from unnest(routed_topics) as route(topic)
    where route.topic is not null
  loop
    perform public.attendance_sync_publish(target_topic, 'metadata');
    if attendance_changed then
      perform public.attendance_sync_publish(target_topic, 'attendance');
    end if;
  end loop;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function public.attendance_sync_profile_trigger()
  from public, anon, authenticated, service_role;
drop trigger if exists attendance_sync_profiles_changed on public.profiles;
create trigger attendance_sync_profiles_changed
after insert or update or delete on public.profiles
for each row execute function public.attendance_sync_profile_trigger();

create or replace function public.attendance_sync_department_trigger()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  department_uuid uuid;
  old_manager_uuid uuid;
  new_manager_uuid uuid;
  metadata_changed boolean := true;
  target_topic text;
  member_uuid uuid;
  routed_topics text[];
begin
  if tg_op = 'INSERT' then
    department_uuid := new.id;
    new_manager_uuid := new.manager_id;
  elsif tg_op = 'DELETE' then
    department_uuid := old.id;
    old_manager_uuid := old.manager_id;
  else
    department_uuid := new.id;
    old_manager_uuid := old.manager_id;
    new_manager_uuid := new.manager_id;
    metadata_changed := new.code is distinct from old.code
      or new.name is distinct from old.name
      or new.manager_name is distinct from old.manager_name
      or new.manager_id is distinct from old.manager_id
      or new.is_active is distinct from old.is_active;
    if not metadata_changed then
      return new;
    end if;
  end if;

  routed_topics := array[
    'attendance:department:' || department_uuid::text,
    'attendance:all',
    case when old_manager_uuid is not null
      then 'attendance:user:' || old_manager_uuid::text end,
    case when new_manager_uuid is not null
      then 'attendance:user:' || new_manager_uuid::text end
  ];
  for target_topic in
    select distinct route.topic
    from unnest(routed_topics) as route(topic)
    where route.topic is not null
  loop
    perform public.attendance_sync_publish(target_topic, 'metadata');
  end loop;

  -- Ordinary employees listen only on their own topic. Fan out metadata-only
  -- hints to current department members as well as the department/global topics.
  for member_uuid in
    select p.id
    from public.profiles p
    where p.department_id = department_uuid
  loop
    perform public.attendance_sync_publish(
      'attendance:user:' || member_uuid::text,
      'metadata'
    );
  end loop;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function public.attendance_sync_department_trigger()
  from public, anon, authenticated, service_role;
drop trigger if exists attendance_sync_departments_changed on public.departments;
create trigger attendance_sync_departments_changed
after insert or update or delete on public.departments
for each row execute function public.attendance_sync_department_trigger();

create or replace function public.attendance_sync_attendance_trigger()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  affected_employee_ids uuid[];
  target_topic text;
begin
  if tg_op = 'INSERT' then
    affected_employee_ids := array[new.employee_id];
  elsif tg_op = 'DELETE' then
    affected_employee_ids := array[old.employee_id];
  else
    affected_employee_ids := array[old.employee_id, new.employee_id];
  end if;

  for target_topic in
    select distinct routes.topic
    from unnest(affected_employee_ids) as affected(employee_id)
    join public.profiles p on p.id = affected.employee_id
    cross join lateral (values
      ('attendance:user:' || p.id::text),
      (case when p.department_id is not null
        then 'attendance:department:' || p.department_id::text end),
      ('attendance:all')
    ) as routes(topic)
    where routes.topic is not null
  loop
    perform public.attendance_sync_publish(target_topic, 'attendance');
  end loop;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function public.attendance_sync_attendance_trigger()
  from public, anon, authenticated, service_role;
drop trigger if exists attendance_sync_attendance_records_changed on public.attendance_records;
create trigger attendance_sync_attendance_records_changed
after insert or update or delete on public.attendance_records
for each row execute function public.attendance_sync_attendance_trigger();

create or replace function public.attendance_sync_system_settings_trigger()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE'
    and new.network_mode is not distinct from old.network_mode
    and new.admin_ip_exempt is not distinct from old.admin_ip_exempt
    and new.admin_exempt_profile_id is not distinct from old.admin_exempt_profile_id then
    return new;
  end if;

  perform public.attendance_sync_publish('attendance:shared', 'network');
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function public.attendance_sync_system_settings_trigger()
  from public, anon, authenticated, service_role;
drop trigger if exists attendance_sync_system_settings_changed on public.system_settings;
create trigger attendance_sync_system_settings_changed
after insert or update or delete on public.system_settings
for each row execute function public.attendance_sync_system_settings_trigger();

create or replace function public.attendance_sync_allowed_networks_trigger()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE'
    and new.network is not distinct from old.network
    and new.is_active is not distinct from old.is_active then
    return new;
  end if;

  perform public.attendance_sync_publish('attendance:shared', 'network');
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function public.attendance_sync_allowed_networks_trigger()
  from public, anon, authenticated, service_role;
drop trigger if exists attendance_sync_allowed_networks_changed on public.allowed_networks;
create trigger attendance_sync_allowed_networks_changed
after insert or update or delete on public.allowed_networks
for each row execute function public.attendance_sync_allowed_networks_trigger();

create or replace function public.attendance_sync_announcement_trigger()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE'
    and new.format is not distinct from old.format
    and new.items is not distinct from old.items
    and new.version is not distinct from old.version
    and new.updated_at is not distinct from old.updated_at
    and new.updated_by is not distinct from old.updated_by then
    return new;
  end if;

  perform public.attendance_sync_publish('attendance:shared', 'announcement');
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function public.attendance_sync_announcement_trigger()
  from public, anon, authenticated, service_role;
drop trigger if exists attendance_sync_announcement_changed on public.staff_announcement;
create trigger attendance_sync_announcement_changed
after insert or update or delete on public.staff_announcement
for each row execute function public.attendance_sync_announcement_trigger();

commit;
