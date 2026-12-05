import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const sql = readFileSync(new URL('../supabase/migrations/006_event_sync.sql', import.meta.url), 'utf8')
const functionBody = name => {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = sql.match(new RegExp(`create or replace function public\\.${escapedName}\\([\\s\\S]*?\\n\\$\\$;`, 'i'))
  assert.ok(match, `function ${name} exists`)
  return match[0]
}

test('sync versions are topic-keyed, server-only, independently monotonic, and not reset on rerun', () => {
  assert.match(sql, /create table if not exists public\.attendance_sync_versions\s*\(\s*topic text primary key/i)
  assert.match(sql, /revoke all on public\.attendance_sync_versions from public, anon, authenticated, service_role;/i)
  for (const domain of ['metadata', 'attendance', 'network', 'announcement']) {
    assert.match(sql, new RegExp(`${domain} = public\\.attendance_sync_versions\\.${domain} \\+ case when p_scope = '${domain}' then 1 else 0 end`, 'i'))
  }
  assert.doesNotMatch(sql, /(?:delete\s+from|truncate\s+)public\.attendance_sync_versions/i)
})

test('Realtime publishes only the scope/version table and the version helper performs no Broadcast send', () => {
  const publisher = functionBody('attendance_sync_publish')
  assert.match(publisher, /insert into public\.attendance_sync_versions[\s\S]*on conflict \(topic\) do update set/i)
  assert.doesNotMatch(publisher, /realtime\.send|attendance_records|employee_no|full_name|client_ip/i)
  const versionTable = sql.match(/create table if not exists public\.attendance_sync_versions\s*\([\s\S]*?\n\);/i)?.[0]
  assert.ok(versionTable)
  assert.doesNotMatch(versionTable, /employee_no|full_name|attendance_records|punched_at|client_ip/i)
  assert.doesNotMatch(versionTable, /updated_at|created_at|timestamp|timestamptz/i)
  assert.match(sql, /alter publication supabase_realtime add table public\.attendance_sync_versions/i)
  assert.doesNotMatch(sql, /(?:alter table|create policy|drop policy|revoke|grant)\s+(?:table\s+)?realtime\.messages/i)
})

test('state RPC rechecks service role and active profile, returning the approved shape', () => {
  const state = functionBody('attendance_sync_state')
  assert.match(state, /coalesce\(auth\.role\(\), ''\)\s*<>\s*'service_role'/i)
  assert.match(state, /p\.id\s*=\s*p_actor_uuid\s+and p\.is_active\s*=\s*true/i)
  for (const property of ['ready', 'scope', 'versions', 'channels']) {
    assert.match(state, new RegExp(`'${property}'`))
  }
  assert.match(sql, /revoke all on function public\.attendance_sync_state\(uuid\)\s+from public, anon, authenticated;/i)
  assert.match(sql, /grant execute on function public\.attendance_sync_state\(uuid\) to service_role;/i)
  assert.match(state, /array_append\(actor_channels, 'attendance:shared'\)/i)
  assert.match(state, /actor\.role in \('admin', 'hr', 'it'\)/i)
  assert.match(state, /actor\.role = 'manager' and actor\.department_id is not null/i)
})

test('Realtime SELECT is RLS-filtered by active profile scope and clients cannot write versions', () => {
  assert.match(sql, /grant select on public\.attendance_sync_versions to authenticated;/i)
  assert.match(sql, /revoke all on public\.attendance_sync_versions from public, anon, authenticated, service_role;/i)
  const policyStart = sql.indexOf('create policy "Active profiles can read authorized attendance sync versions"')
  assert.notEqual(policyStart, -1)
  const policyEnd = sql.indexOf(');', policyStart) + 2
  const policy = sql.slice(policyStart, policyEnd)
  assert.match(policy, /on public\.attendance_sync_versions\s+for select\s+to authenticated/i)
  assert.match(policy, /public\.current_profile\(\) actor/i)
  assert.match(policy, /actor\.is_active = true/i)
  assert.match(policy, /topic = 'attendance:all'.*actor\.role in \('admin', 'hr', 'it'\)/is)
  assert.match(policy, /topic = 'attendance:department:'.*actor\.department_id::text/is)
  assert.match(policy, /topic = 'attendance:user:'.*actor\.id::text/is)
  assert.match(policy, /else false/i)
  assert.match(sql, /for select\s+to authenticated/i)
  assert.doesNotMatch(sql, /create policy[\s\S]{0,400}for insert[\s\S]{0,400}on public\.attendance_sync_versions/i)
})

test('triggers invalidate only relevant scopes and profile scope changes bump metadata plus attendance', () => {
  for (const trigger of [
    'attendance_sync_profiles_changed',
    'attendance_sync_departments_changed',
    'attendance_sync_attendance_records_changed',
    'attendance_sync_system_settings_changed',
    'attendance_sync_allowed_networks_changed',
    'attendance_sync_announcement_changed',
  ]) assert.match(sql, new RegExp(`create trigger ${trigger}`, 'i'))

  const profile = functionBody('attendance_sync_profile_trigger')
  assert.match(profile, /new\.department_id is distinct from old\.department_id[\s\S]*new\.role is distinct from old\.role/i)
  assert.match(profile, /attendance_sync_publish\(target_topic, 'metadata'\);\s+if attendance_changed then\s+perform public\.attendance_sync_publish\(target_topic, 'attendance'\)/i)
  assert.match(profile, /if tg_op = 'DELETE' then\s+return old;/i)

  const attendance = functionBody('attendance_sync_attendance_trigger')
  assert.match(attendance, /array\[old\.employee_id, new\.employee_id\]/i)
  assert.match(attendance, /attendance:department:/i)
  assert.match(attendance, /attendance_sync_publish\(target_topic, 'attendance'\)/i)
  assert.doesNotMatch(attendance, /attendance:shared/i)
  assert.match(attendance, /if tg_op = 'DELETE' then\s+return old;/i)
})
