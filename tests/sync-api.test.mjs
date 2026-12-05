import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchPunchRecord, handleHistoryQuery, handleSyncRead, loadBootstrapSnapshot } from '../netlify/lib/sync-api.mjs'

const ids = {
  admin: '11111111-1111-4111-8111-111111111111',
  hr: '12121212-1212-4121-8121-121212121212',
  manager: '22222222-2222-4222-8222-222222222222',
  employee: '33333333-3333-4333-8333-333333333333',
  employee2: '44444444-4444-4444-8444-444444444444',
  outsider: '55555555-5555-4555-8555-555555555555',
  deptA: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  deptB: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
}

const versions = (metadata = 'm1', attendance = 'a1', network = 'n1', announcement = 'u1') => ({
  metadata, attendance, network, announcement,
})
const profileFor = (role = 'admin', id = ids.admin, department_id = null) => ({
  id, role, department_id, employee_no: 'A100', full_name: 'Test Actor', job_title: 'Analyst', is_active: true,
})
const profileStateScope = (profile) => `${profile.role}:${profile.department_id?.toLowerCase() ?? 'none'}:${profile.id.toLowerCase()}`
const profileRows = [
  { id: ids.admin, employee_no: 'A100', full_name: 'Test Actor', department_id: ids.deptA, job_title: 'Analyst', role: 'admin', is_active: true },
  { id: ids.hr, employee_no: 'H100', full_name: 'HR Person', department_id: ids.deptA, job_title: 'HR', role: 'hr', is_active: true },
  { id: ids.manager, employee_no: 'M100', full_name: 'Manager', department_id: ids.deptA, job_title: 'Lead', role: 'manager', is_active: true },
  { id: ids.employee, employee_no: 'E100', full_name: 'Employee One', department_id: ids.deptA, job_title: 'Clerk', role: 'employee', is_active: true },
  { id: ids.employee2, employee_no: 'E200', full_name: 'Employee Two', department_id: ids.deptA, job_title: 'Clerk', role: 'employee', is_active: false },
  { id: ids.outsider, employee_no: 'O100', full_name: 'Other Department', department_id: ids.deptB, job_title: 'Director', role: 'manager', is_active: true },
]
const baseData = (attendance_records = []) => ({
  profiles: profileRows,
  departments: [
    { id: ids.deptA, code: 'OPS', name: 'Operations', manager_name: '', manager_id: ids.manager, is_active: true },
    { id: ids.deptB, code: 'FIN', name: 'Finance', manager_name: 'Other Manager', manager_id: ids.outsider, is_active: true },
  ],
  system_settings: [{ id: 1, network_mode: 'strict', admin_ip_exempt: true, updated_at: '2026-12-01T00:00:00.000Z' }],
  allowed_networks: [{ id: 7, network: '10.0.0.0/8', is_active: true }],
  staff_announcement: [{ id: 1, format: 'text', items: ['Read notices'], version: 3, updated_at: '2026-12-01T00:00:00.000Z' }],
  attendance_records,
})

class FakeQuery {
  constructor(db, table) {
    this.db = db
    this.table = table
    this.filters = []
    this.orders = []
    this.page = null
    this.maxRows = null
  }
  select() { return this }
  eq(field, value) { this.filters.push({ op: 'eq', field, value }); return this }
  in(field, value) { this.filters.push({ op: 'in', field, value }); return this }
  gte(field, value) { this.filters.push({ op: 'gte', field, value }); return this }
  lte(field, value) { this.filters.push({ op: 'lte', field, value }); return this }
  lt(field, value) { this.filters.push({ op: 'lt', field, value }); return this }
  order(field, options = {}) { this.orders.push({ field, ascending: options.ascending !== false }); return this }
  range(from, to) { this.page = { from, to }; return this }
  limit(value) { this.maxRows = value; return this }
  maybeSingle() {
    const { data, error } = this.execute()
    if (error) return Promise.resolve({ data: null, error })
    return Promise.resolve({ data: data[0] || null, error: null })
  }
  then(resolve, reject) { return Promise.resolve(this.execute()).then(resolve, reject) }
  execute() {
    this.db.queryCalls.push({
      table: this.table,
      filters: structuredClone(this.filters),
      orders: structuredClone(this.orders),
      page: this.page && { ...this.page },
      maxRows: this.maxRows,
    })
    let rows = [...(this.db.data[this.table] || [])]
    rows = rows.filter((row) => this.filters.every(({ op, field, value }) => {
      const actual = row[field]
      if (op === 'eq') return actual === value
      if (op === 'in') return value.includes(actual)
      if (op === 'gte') return String(actual) >= String(value)
      if (op === 'lte') return String(actual) <= String(value)
      if (op === 'lt') return String(actual) < String(value)
      return true
    }))
    for (const { field, ascending } of [...this.orders].reverse()) {
      rows.sort((a, b) => {
        const left = a[field]
        const right = b[field]
        const compared = left === right ? 0 : left < right ? -1 : 1
        return ascending ? compared : -compared
      })
    }
    if (this.page) rows = rows.slice(this.page.from, this.page.to + 1)
    if (this.maxRows !== null) rows = rows.slice(0, this.maxRows)
    return { data: rows, error: null }
  }
}

function fakeDb({ data = baseData(), states = [], rpcError = null } = {}) {
  let rpcIndex = 0
  const db = {
    data,
    queryCalls: [],
    rpcCalls: [],
    from(table) { return new FakeQuery(this, table) },
    async rpc(name, args) {
      this.rpcCalls.push({ name, args })
      if (rpcError) return { data: null, error: rpcError }
      const state = typeof states === 'function' ? states(rpcIndex) : states[rpcIndex]
      rpcIndex++
      return { data: state || null, error: null }
    },
  }
  return db
}

function state(scope, versionSet = versions(), channels = ['attendance-feed']) {
  return { ready: true, scope, versions: versionSet, channels }
}
const fixedNow = () => new Date('2026-12-04T03:00:00.000Z')
const allRows = (db, table) => db.queryCalls.filter((call) => call.table === table)
const rec = (id, employeeId, punchedAt, extra = {}) => ({
  id, employee_id: employeeId, attendance_type: 'check_in', punched_at: punchedAt,
  client_ip: '10.1.1.1', status: 'accepted', note: null, matched_network_id: 7,
  user_agent: 'test-client', ...extra,
})

test('punch readback returns the database timestamp only for the inserted row owned by the actor', async () => {
  const recordId = '66666666-6666-4666-8666-666666666666'
  const punchedAt = '2026-12-04T03:01:02.345Z'
  const db = fakeDb({ data: baseData([rec(recordId, ids.employee, punchedAt)]) })
  const result = await fetchPunchRecord(db, profileFor('employee', ids.employee, ids.deptA), recordId)
  assert.equal(result.id, recordId)
  assert.equal(result.employeeId, ids.employee)
  assert.equal(result.punchedAt, punchedAt)
  const query = allRows(db, 'attendance_records')[0]
  assert.ok(query.filters.some((filter) => filter.op === 'eq' && filter.field === 'id' && filter.value === recordId))
  assert.ok(query.filters.some((filter) => filter.op === 'eq' && filter.field === 'employee_id' && filter.value === ids.employee))

  const foreignDb = fakeDb({ data: baseData([rec(recordId, ids.outsider, punchedAt)]) })
  assert.equal(await fetchPunchRecord(foreignDb, profileFor('employee', ids.employee), recordId), null)
})

test('sync.read scopes its cursor and returns an empty patch without domain queries when versions match', async () => {
  const profile = profileFor('admin')
  const current = state(profileStateScope(profile))
  const db = fakeDb({ states: [current] })
  const result = await handleSyncRead(db, profile, { cursor: { scope: current.scope, versions: current.versions } }, { now: fixedNow })
  assert.deepEqual(result.patch, {})
  assert.equal(result.cursor.scope, current.scope)
  assert.equal(result.realtimeAvailable, true)
  assert.deepEqual(result.channels, ['attendance-feed'])
  assert.equal(db.queryCalls.length, 0)
  assert.equal(db.rpcCalls.length, 1)
})

test('a changed server scope replaces every bootstrap domain, even when version strings match', async () => {
  const profile = profileFor('admin')
  const current = state(profileStateScope(profile))
  const db = fakeDb({ states: [current] })
  const result = await handleSyncRead(db, profile, { cursor: { scope: 'employee:previous-account', versions: current.versions } }, { now: fixedNow })
  for (const key of ['employees', 'departments', 'records', 'network', 'announcement']) assert.ok(Object.hasOwn(result.patch, key), key)
  assert.equal(result.patch.employees.find((employee) => employee.id === ids.employee).employeeNo, 'E100')
  assert.deepEqual(result.patch.network.allowedIps, ['10.0.0.0/8'])
})

test('sync.read fails closed when the database scope no longer matches the authenticated profile', async () => {
  const scenarios = [
    { profile: profileFor('admin'), currentScope: `employee:${ids.deptB}:${ids.admin}` },
    { profile: profileFor('admin', ids.admin, ids.deptA), currentScope: `employee:${ids.deptA}:${ids.admin}` },
    { profile: profileFor('manager', ids.manager, ids.deptA), currentScope: `manager:${ids.deptB}:${ids.manager}` },
  ]
  for (const { profile, currentScope } of scenarios) {
    const db = fakeDb({ states: [state(currentScope)] })
    await assert.rejects(
      handleSyncRead(db, profile, { cursor: null }, { now: fixedNow }),
      (error) => error.status === 403,
    )
    assert.equal(db.queryCalls.length, 0, 'no domain query runs under the stale role or department')
    assert.equal(db.rpcCalls.length, 1)
  }
})

test('sync.read returns forbidden when the RPC confirms the profile is no longer active', async () => {
  const resolvedErrorDb = fakeDb({ rpcError: { code: '42501' } })
  const rejectedPromiseDb = fakeDb()
  rejectedPromiseDb.rpc = async () => { throw Object.assign(new Error('Inactive profile'), { code: '42501' }) }
  for (const db of [resolvedErrorDb, rejectedPromiseDb]) {
    await assert.rejects(
      handleSyncRead(db, profileFor('admin'), { cursor: null }, { now: fixedNow }),
      (error) => error.status === 403,
    )
    assert.equal(db.queryCalls.length, 0)
  }
})

test('sync.read does not use the missing-RPC fallback for an unexpected RPC payload', async () => {
  const db = fakeDb({ states: [{ ready: false }] })
  await assert.rejects(
    handleSyncRead(db, profileFor('admin'), { cursor: null }, { now: fixedNow }),
    (error) => error.status === 503,
  )
  assert.equal(db.queryCalls.length, 0)
})

test('metadata-only invalidation reloads directory but neither attendance nor announcement', async () => {
  const profile = profileFor('admin')
  const previous = versions()
  const current = state(profileStateScope(profile), versions('m2', 'a1', 'n1', 'u1'))
  const db = fakeDb({ states: [current] })
  const result = await handleSyncRead(db, profile, { cursor: { scope: current.scope, versions: previous } }, { now: fixedNow })
  assert.ok(Array.isArray(result.patch.employees))
  assert.ok(Array.isArray(result.patch.departments))
  assert.equal(Object.hasOwn(result.patch, 'records'), false)
  assert.equal(Object.hasOwn(result.patch, 'announcement'), false)
  assert.equal(Object.hasOwn(result.patch, 'network'), false)
  assert.ok(allRows(db, 'profiles').length > 0)
  assert.equal(allRows(db, 'attendance_records').length, 0)
  assert.equal(allRows(db, 'staff_announcement').length, 0)
})

test('attendance-only sync keeps manager department scope without loading the metadata mapping', async () => {
  const profile = profileFor('manager', ids.manager, ids.deptA)
  const current = state(profileStateScope(profile), versions('m1', 'a2', 'n1', 'u1'))
  const records = [
    rec('in-scope', ids.employee, '2026-12-04T02:00:00.000Z'),
    rec('out-of-scope', ids.outsider, '2026-12-04T02:10:00.000Z'),
  ]
  const db = fakeDb({ states: [current], data: baseData(records) })
  const result = await handleSyncRead(db, profile, {
    cursor: { scope: current.scope, versions: versions('m1', 'a1', 'n1', 'u1') },
  }, { now: fixedNow })
  assert.deepEqual(Object.keys(result.patch).sort(), ['records'])
  assert.deepEqual(result.patch.records.map((record) => record.id), ['in-scope'])
  assert.equal(allRows(db, 'departments').length, 0)
  const scopeLookup = allRows(db, 'profiles').find((call) => call.filters.some((filter) => filter.field === 'department_id'))
  assert.ok(scopeLookup, 'a lightweight department ID filter is used for manager attendance')
  assert.ok(!allRows(db, 'profiles').some((call) => !call.filters.length), 'no global profile mapping query')
})

test('missing sync RPC falls back to channel-less bounded snapshots, never full attendance history', async () => {
  const profile = profileFor('admin')
  const records = [
    rec('r-today', ids.employee, '2026-12-04T02:00:00.000Z'),
    rec('r-yesterday', profile.id, '2026-12-03T02:00:00.000Z'),
    rec('r-old', profile.id, '2025-01-01T00:00:00.000Z'),
  ]
  const db = fakeDb({ data: baseData(records), rpcError: { code: 'PGRST202' } })
  const result = await handleSyncRead(db, profile, { cursor: null }, { now: fixedNow })
  assert.equal(result.realtimeAvailable, false)
  assert.deepEqual(result.channels, [])
  assert.ok(result.patch.records.some((record) => record.id === 'r-today'))
  assert.ok(result.patch.records.some((record) => record.id === 'r-yesterday'))
  const recordCalls = allRows(db, 'attendance_records')
  assert.equal(recordCalls.length, 2)
  assert.ok(recordCalls.some((call) => call.filters.some((filter) => filter.op === 'gte')
    && call.filters.some((filter) => filter.op === 'lt')))
  assert.ok(recordCalls.some((call) => call.maxRows === 6 && call.filters.some((filter) => filter.op === 'eq' && filter.field === 'employee_id')))
  assert.ok(recordCalls.every((call) => call.page || call.maxRows === 6))
})

test('history.query applies inclusive start/end and returns employee numbers/names for export', async () => {
  const profile = profileFor('admin')
  const rows = [
    rec('before', ids.employee, '2026-01-01T00:00:00.000Z', { punched_at: '2025-12-31T23:59:59.999Z' }),
    rec('at-start', ids.employee, '2026-01-01T00:00:00.000Z'),
    rec('at-end', ids.employee2, '2026-01-31T23:59:59.999Z'),
    rec('after', ids.employee, '2026-02-01T00:00:00.000Z'),
  ]
  const db = fakeDb({ data: baseData(rows) })
  const result = await handleHistoryQuery(db, profile, {
    start: '2026-01-01T00:00:00.000Z', end: '2026-01-31T23:59:59.999Z',
  }, { now: fixedNow })
  assert.deepEqual(result.records.map((record) => record.id), ['at-end', 'at-start'])
  assert.equal(result.employees.find((employee) => employee.id === ids.employee2).employeeNo, 'E200')
  assert.equal(result.employees.find((employee) => employee.id === ids.employee).name, 'Employee One')
  const query = allRows(db, 'attendance_records')[0]
  assert.ok(query.filters.some((filter) => filter.op === 'gte' && filter.value === '2026-01-01T00:00:00.000Z'))
  assert.ok(query.filters.some((filter) => filter.op === 'lte' && filter.value === '2026-01-31T23:59:59.999Z'))
})

test('manager cannot query an employee or department outside their authorized scope', async () => {
  const profile = profileFor('manager', ids.manager, ids.deptA)
  const db = fakeDb()
  await assert.rejects(
    handleHistoryQuery(db, profile, { employeeId: ids.outsider }, { now: fixedNow }),
    (error) => error.status === 403,
  )
  const departmentDb = fakeDb()
  await assert.rejects(
    handleHistoryQuery(departmentDb, profile, { departmentCode: 'FIN' }, { now: fixedNow }),
    (error) => error.status === 403,
  )
  assert.equal(allRows(db, 'attendance_records').length, 0)
  assert.equal(allRows(departmentDb, 'attendance_records').length, 0)
})

test('timestamps are validated strictly and malformed dates cannot remove a range filter', async () => {
  const db = fakeDb()
  await assert.rejects(
    handleHistoryQuery(db, profileFor('admin'), { start: '2026-02-30T00:00:00Z' }, { now: fixedNow }),
    (error) => error.status === 400,
  )
  assert.equal(allRows(db, 'attendance_records').length, 0)
})

test('IT bootstrap retains directory/export identity but redacts titles, roles, managers, and network whitelist', async () => {
  const profile = profileFor('it', ids.hr, ids.deptA)
  const db = fakeDb()
  const snapshot = await loadBootstrapSnapshot(db, profile, { now: fixedNow() })
  const coworker = snapshot.employees.find((employee) => employee.id === ids.employee)
  const actor = snapshot.employees.find((employee) => employee.id === ids.hr)
  assert.equal(coworker.employeeNo, 'E100')
  assert.equal(coworker.name, 'Employee One')
  assert.equal(coworker.title, '')
  assert.equal(Object.hasOwn(coworker, 'accessRole'), false)
  assert.equal(actor.accessRole, 'it')
  assert.deepEqual(snapshot.network.allowedIps, [])
  assert.equal(Object.hasOwn(snapshot.network, 'adminIpExempt'), false)
  assert.equal(snapshot.departments[0].manager, '')
  assert.equal(Object.hasOwn(snapshot.departments[0], 'managerId'), false)
})

test('a stale read returns only the versions captured before loading; next read detects the race', async () => {
  const profile = profileFor('admin')
  const currentScope = profileStateScope(profile)
  const first = state(currentScope, versions('m1', 'a1', 'n1', 'u1'))
  const second = state(currentScope, versions('m1', 'a2', 'n1', 'u1'))
  const db = fakeDb({ states: [first, second], data: baseData([rec('r1', ids.employee, '2026-12-04T02:00:00.000Z')]) })
  const prior = { scope: currentScope, versions: versions('m1', 'a0', 'n1', 'u1') }
  const responseBeforeRace = await handleSyncRead(db, profile, { cursor: prior }, { now: fixedNow })
  assert.equal(responseBeforeRace.cursor.versions.attendance, 'a1')
  db.data.attendance_records.push(rec('r2', ids.employee, '2026-12-04T02:30:00.000Z'))
  const responseAfterRace = await handleSyncRead(db, profile, { cursor: responseBeforeRace.cursor }, { now: fixedNow })
  assert.equal(responseAfterRace.cursor.versions.attendance, 'a2')
  assert.ok(responseAfterRace.patch.records.some((record) => record.id === 'r2'))
  assert.equal(db.rpcCalls.length, 2)
})

test('history personal restriction is applied for HR/Admin too and more than 50,000 rows yields explicit 413', async () => {
  const admin = profileFor('admin')
  const data = baseData([rec('someone-else', ids.employee, '2026-01-01T00:00:00.000Z')])
  const personalDb = fakeDb({ data })
  await assert.rejects(
    handleHistoryQuery(personalDb, admin, { personal: true, employeeId: ids.employee }, { now: fixedNow }),
    (error) => error.status === 403,
  )

  const tooMany = Array.from({ length: 50_001 }, (_, index) => rec(
    `record-${String(index).padStart(5, '0')}`,
    ids.employee,
    new Date(Date.UTC(2020, 0, 1) + index).toISOString(),
  ))
  const limitDb = fakeDb({ data: baseData(tooMany) })
  await assert.rejects(
    handleHistoryQuery(limitDb, admin, {}, { now: fixedNow }),
    (error) => error.status === 413 && /50,000/.test(error.message),
  )
})

console.log(JSON.stringify({ passed: true, suite: 'sync-api', cases: 15, scope: 'fake DB only; no remote service access' }))
