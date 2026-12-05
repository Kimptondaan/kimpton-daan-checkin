import { randomUUID } from 'node:crypto'

const ZERO_UUID = '00000000-0000-0000-0000-000000000000'
const GLOBAL_ROLES = new Set(['admin', 'hr', 'it'])
const NETWORK_WHITELIST_ROLES = new Set(['admin', 'hr'])
const RECORD_COLUMNS = 'id, employee_id, attendance_type, punched_at, client_ip, status, note, matched_network_id, user_agent'
const EMPLOYEE_COLUMNS = 'id, employee_no, full_name, department_id, job_title, role, is_active'
const DEPARTMENT_COLUMNS = 'id, code, name, manager_name, manager_id, is_active'
const RECORD_LIMIT = 50_000
const PAGE_SIZE = 1_000

const fail = (message, status = 500) => Object.assign(new Error(message), { status })
const isUuid = (value) => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)

function roleScope(profile) {
  const role = typeof profile?.role === 'string' ? profile.role : 'unknown'
  const id = typeof profile?.id === 'string' ? profile.id.toLowerCase() : 'unknown'
  const department = typeof profile?.department_id === 'string' ? profile.department_id.toLowerCase() : 'none'
  return GLOBAL_ROLES.has(role) ? `${role}:${id}`
    : role === 'manager' ? `manager:${id}:${department}`
      : `${role}:${id}`
}

function profileStateScope(profile) {
  const role = typeof profile?.role === 'string' ? profile.role : 'unknown'
  const id = typeof profile?.id === 'string' ? profile.id.toLowerCase() : 'unknown'
  const department = typeof profile?.department_id === 'string' ? profile.department_id.toLowerCase() : 'none'
  return `${role}:${department}:${id}`
}

function isMissingSyncRpc(error) {
  return ['42883', 'PGRST202', 'PGRST203'].includes(error?.code)
}

function validVersions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const keys = ['metadata', 'attendance', 'network', 'announcement']
  if (!keys.every((key) => typeof value[key] === 'string' && value[key].length <= 512)) return null
  return Object.fromEntries(keys.map((key) => [key, value[key]]))
}

async function readSyncState(db, profile) {
  let result
  let missingRpc = false
  try {
    if (typeof db.rpc !== 'function') throw Object.assign(new Error('RPC unavailable'), { code: 'PGRST202' })
    result = await db.rpc('attendance_sync_state', { p_actor_uuid: profile.id })
  } catch (error) {
    if (error?.code === '42501') throw fail('帳號已停用或權限已變更，請重新登入。', 403)
    if (!isMissingSyncRpc(error)) throw fail('同步狀態讀取失敗，請稍後重試。', 503)
    missingRpc = true
    result = { data: null, error }
  }
  if (result?.error) {
    if (isMissingSyncRpc(result.error)) missingRpc = true
    else if (result.error.code === '42501') throw fail('帳號已停用或權限已變更，請重新登入。', 403)
    else throw fail('同步狀態讀取失敗，請稍後重試。', 503)
  }
  const state = result?.data
  if (state?.ready === true) {
    if (typeof state.scope !== 'string' || state.scope.length === 0 || state.scope.length > 512) {
      throw fail('同步狀態格式不正確，請稍後重試。', 503)
    }
    if (state.scope !== profileStateScope(profile)) {
      throw fail('帳號權限已變更，請重新登入。', 403)
    }
    const versions = validVersions(state.versions)
    if (!versions || !Array.isArray(state.channels)
      || !state.channels.every((channel) => typeof channel === 'string' && channel.length <= 128)) {
      throw fail('同步狀態格式不正確，請稍後重試。', 503)
    }
    return {
      ready: true,
      scope: state.scope,
      versions,
      channels: [...new Set(state.channels)].slice(0, 32),
    }
  }

  if (!missingRpc) throw fail('同步狀態格式不正確，請稍後重試。', 503)

  // Until the additive SQL RPC is installed, deliberately return no realtime
  // channels and a changing opaque timestamp. The caller then refreshes only
  // the bounded bootstrap domains on its normal polling interval.
  const stamp = randomUUID()
  return {
    ready: false,
    scope: roleScope(profile),
    versions: { metadata: stamp, attendance: stamp, network: stamp, announcement: stamp },
    channels: [],
  }
}

function validCursor(cursor) {
  if (cursor === undefined || cursor === null) return null
  if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)
    || typeof cursor.scope !== 'string' || !cursor.scope || cursor.scope.length > 512) {
    throw fail('同步游標格式不正確。', 400)
  }
  const versions = validVersions(cursor.versions)
  if (!versions) throw fail('同步游標版本格式不正確。', 400)
  return { scope: cursor.scope, versions }
}

function cursorChanges(cursor, state, force) {
  if (force || !cursor || cursor.scope !== state.scope) {
    return { scope: true, metadata: true, attendance: true, network: true, announcement: true }
  }
  return {
    scope: false,
    metadata: cursor.versions.metadata !== state.versions.metadata,
    attendance: cursor.versions.attendance !== state.versions.attendance,
    network: cursor.versions.network !== state.versions.network,
    announcement: cursor.versions.announcement !== state.versions.announcement,
  }
}

function queryFailure(error, message) {
  if (error?.status) throw error
  throw fail(message)
}

async function allRows(makeQuery, message = '雲端資料讀取失敗，請稍後重試。') {
  const rows = []
  for (let offset = 0; offset <= RECORD_LIMIT; offset += PAGE_SIZE) {
    const to = offset + PAGE_SIZE - 1
    let result
    try { result = await makeQuery().range(offset, to) } catch (error) { queryFailure(error, message) }
    if (result?.error) throw fail(message)
    const data = result?.data || []
    if (rows.length + data.length > RECORD_LIMIT) {
      throw fail('查詢資料超過 50,000 筆上限，請縮小日期或部門範圍後重試。', 413)
    }
    rows.push(...data)
    if (data.length < PAGE_SIZE) return rows
  }
  throw fail('查詢資料超過 50,000 筆上限，請縮小日期或部門範圍後重試。', 413)
}

async function oneRow(query, message) {
  let result
  try { result = await query.maybeSingle() } catch (error) { queryFailure(error, message) }
  if (result?.error) throw fail(message)
  return result?.data || null
}

function scopedDirectoryQuery(query, profile) {
  if (GLOBAL_ROLES.has(profile.role)) return query
  if (profile.role === 'manager' && profile.department_id) return query.eq('department_id', profile.department_id)
  return query.eq('id', profile.id)
}

function scopedDepartmentQuery(query, profile) {
  if (GLOBAL_ROLES.has(profile.role)) return query
  return profile.department_id ? query.eq('id', profile.department_id) : query.eq('id', ZERO_UUID)
}

function mapEmployee(employee, departments, role, actorId) {
  const department = departments.get(employee.department_id)
  const base = {
    id: employee.id,
    employeeNo: employee.employee_no,
    name: employee.full_name,
    department: department?.name || '',
    departmentCode: department?.code || '',
    active: employee.is_active,
  }
  // Preserve the existing IT redaction: directory, export and activation fields
  // only, with the IT role exposed solely for the signed-in account.
  if (role === 'it') return { ...base, title: '', ...(employee.id === actorId ? { accessRole: 'it' } : {}) }
  return { ...base, title: employee.job_title || '', accessRole: employee.role }
}

async function loadDirectory(db, profile) {
  const employees = await allRows(() => scopedDirectoryQuery(
    db.from('profiles').select(EMPLOYEE_COLUMNS).order('id'), profile,
  ), '員工資料讀取失敗。')
  const departments = await allRows(() => scopedDepartmentQuery(
    db.from('departments').select(DEPARTMENT_COLUMNS).order('id'), profile,
  ), '部門資料讀取失敗。')

  // The attendance policy permits a manager to read their own row even if their
  // profile is not linked to the managed department. Keep that same authorization
  // when constructing filters and return their own export identity as well.
  let ownProfile = employees.find((employee) => employee.id === profile.id)
  if (!ownProfile && !GLOBAL_ROLES.has(profile.role)) {
    ownProfile = await oneRow(db.from('profiles').select(EMPLOYEE_COLUMNS).eq('id', profile.id), '員工資料讀取失敗。')
    if (ownProfile) employees.push(ownProfile)
  }

  const managerIds = [...new Set(departments.map((department) => department.manager_id).filter(isUuid))]
  const managers = managerIds.length
    ? await allRows(() => db.from('profiles').select('id, full_name').in('id', managerIds).order('id'), '部門主管資料讀取失敗。')
    : []
  const managerMap = new Map(managers.map((manager) => [manager.id, manager]))
  const departmentMap = new Map(departments.map((department) => [department.id, department]))

  return {
    employees: employees.map((employee) => mapEmployee(employee, departmentMap, profile.role, profile.id)),
    departments: departments.map((department) => {
      const linkedManager = managerMap.get(department.manager_id)
      const manager = linkedManager?.full_name || department.manager_name || ''
      return {
        id: department.id,
        code: department.code,
        name: department.name,
        manager: profile.role === 'it' ? '' : manager,
        ...(department.manager_id && profile.role !== 'it' ? { managerId: department.manager_id } : {}),
        active: department.is_active,
      }
    }),
    employeeRows: employees,
    departmentRows: departments,
  }
}

function mapNetwork(network, role) {
  return {
    mode: network.mode,
    allowedIps: NETWORK_WHITELIST_ROLES.has(role) ? network.networks.map((item) => item.network) : [],
    ...(NETWORK_WHITELIST_ROLES.has(role) ? { adminIpExempt: network.adminIpExempt } : {}),
    updatedAt: network.updatedAt,
  }
}

async function loadNetworkConfig(db) {
  let settingsResult
  let networksResult
  try {
    ;[settingsResult, networksResult] = await Promise.all([
      db.from('system_settings').select('id, network_mode, admin_ip_exempt, admin_exempt_profile_id, updated_at').eq('id', 1).maybeSingle(),
      db.from('allowed_networks').select('id, network').eq('is_active', true).order('id'),
    ])
  } catch { throw fail('公司網路設定讀取失敗。') }
  if (settingsResult?.error || networksResult?.error || !settingsResult?.data) throw fail('公司網路設定讀取失敗。')
  return {
    mode: settingsResult.data.network_mode === 'strict' ? 'strict' : 'test',
    adminIpExempt: settingsResult.data.admin_ip_exempt === true,
    updatedAt: settingsResult.data.updated_at,
    networks: networksResult.data || [],
  }
}

const UNAVAILABLE_ANNOUNCEMENT = { format: 'text', items: [], version: 0, updatedAt: null, available: false }
async function loadAnnouncement(db) {
  let result
  try {
    result = await db.from('staff_announcement').select('format, items, version, updated_at').eq('id', 1).maybeSingle()
  } catch { throw fail('公告讀取失敗，請稍後重試。', 503) }
  if (result?.error) {
    if (['42P01', 'PGRST205'].includes(result.error.code)) return { ...UNAVAILABLE_ANNOUNCEMENT }
    throw fail('公告讀取失敗，請稍後重試。', 503)
  }
  const data = result?.data
  if (!data) return { ...UNAVAILABLE_ANNOUNCEMENT }
  return { format: data.format, items: data.items, version: data.version, updatedAt: data.updated_at, available: true }
}

function mapAttendanceRecord(record, network) {
  return {
    id: record.id,
    employeeId: record.employee_id,
    type: record.attendance_type,
    punchedAt: record.punched_at,
    ip: record.client_ip || '',
    networkName: record.user_agent === '管理者補登' || record.status === 'manual'
      ? ''
      : (network.mode === 'strict' && record.note === 'ADMIN_IP_EXEMPT'
        ? '管理者 IP 例外'
        : (record.matched_network_id ? '公司允許網路' : '未限制網路')),
    status: record.status === 'rejected' ? 'rejected' : 'accepted',
  }
}

function recordQuery(db, profile, ids = null) {
  let query = db.from('attendance_records').select(RECORD_COLUMNS)
  if (!GLOBAL_ROLES.has(profile.role) || ids) {
    const employeeIds = ids || [profile.id]
    query = employeeIds.length ? query.in('employee_id', employeeIds) : query.eq('employee_id', ZERO_UUID)
  }
  return query.order('punched_at', { ascending: false }).order('id', { ascending: true })
}

function recordSort(a, b) {
  const aTime = timestampNanoseconds(a.punched_at)
  const bTime = timestampNanoseconds(b.punched_at)
  if (aTime !== bTime) return aTime > bTime ? -1 : 1
  return String(a.id).localeCompare(String(b.id))
}

function timestampNanoseconds(value) {
  const text = String(value || '')
  const match = text.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/)
  if (!match) return 0n
  const wholeMilliseconds = Date.parse(`${match[1]}${match[3]}`)
  if (!Number.isFinite(wholeMilliseconds)) return 0n
  const fraction = BigInt((match[2] || '').slice(0, 9).padEnd(9, '0') || '0')
  return BigInt(wholeMilliseconds) * 1_000_000n + fraction
}

function directoryEmployeeIds(directory, profile) {
  if (GLOBAL_ROLES.has(profile.role)) return null
  const ids = new Set(directory?.employeeRows?.map((employee) => employee.id) || [])
  ids.add(profile.id)
  return [...ids]
}

async function recordScopeIds(db, profile, directory) {
  if (GLOBAL_ROLES.has(profile.role)) return null
  if (directory) return directoryEmployeeIds(directory, profile)
  if (profile.role !== 'manager' || !profile.department_id) return [profile.id]
  const scopedEmployees = await allRows(() => db.from('profiles').select('id')
    .eq('department_id', profile.department_id).order('id'), '員工範圍讀取失敗。')
  return [...new Set([...scopedEmployees.map((employee) => employee.id), profile.id])]
}

function taipeiDayBounds(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now)
  if (!Number.isFinite(date.getTime())) throw fail('伺服器日期不正確。')
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  const day = `${values.year}-${values.month}-${values.day}`
  const start = new Date(`${day}T00:00:00+08:00`).toISOString()
  const [year, month, dateOfMonth] = day.split('-').map(Number)
  const next = new Date(Date.UTC(year, month - 1, dateOfMonth + 1) - 8 * 60 * 60 * 1000).toISOString()
  return { start, end: next }
}

async function loadBootstrapRecords(db, profile, directory, network, now) {
  const ids = await recordScopeIds(db, profile, directory)
  const { start, end } = taipeiDayBounds(now)
  const dayRecords = await allRows(() => recordQuery(db, profile, ids)
    .gte('punched_at', start).lt('punched_at', end), '出勤紀錄讀取失敗。')

  let ownResult
  try {
    ownResult = await db.from('attendance_records').select(RECORD_COLUMNS)
      .eq('employee_id', profile.id).order('punched_at', { ascending: false })
      .order('id', { ascending: true }).limit(6)
  } catch { throw fail('個人出勤紀錄讀取失敗。') }
  if (ownResult?.error) throw fail('個人出勤紀錄讀取失敗。')
  const byId = new Map(dayRecords.map((record) => [record.id, record]))
  for (const record of ownResult?.data || []) byId.set(record.id, record)
  return [...byId.values()].sort(recordSort).map((record) => mapAttendanceRecord(record, network))
}

export async function loadBootstrapSnapshot(db, profile, { now = new Date() } = {}) {
  const [directory, network, announcement] = await Promise.all([
    loadDirectory(db, profile), loadNetworkConfig(db), loadAnnouncement(db),
  ])
  const records = await loadBootstrapRecords(db, profile, directory, network, now)
  return {
    employees: directory.employees,
    departments: directory.departments,
    announcement,
    records,
    adminPassword: '',
    network: mapNetwork(network, profile.role),
  }
}

export async function handleSyncRead(db, profile, input, { now = () => new Date() } = {}) {
  if (input?.force !== undefined && typeof input.force !== 'boolean') throw fail('force 必須是布林值。', 400)
  const previous = validCursor(input?.cursor)
  const state = await readSyncState(db, profile)
  const changed = cursorChanges(previous, state, input?.force === true)
  const hasChanges = ['metadata', 'attendance', 'network', 'announcement'].some((key) => changed[key])
  const checkedAt = now().toISOString()
  const cursor = { scope: state.scope, versions: state.versions }
  if (!hasChanges) {
    return { patch: {}, cursor, channels: state.channels, realtimeAvailable: state.ready && state.channels.length > 0, checkedAt }
  }

  const patch = {}
  if (changed.scope) patch.adminPassword = ''
  let directory = null
  if (changed.metadata) {
    directory = await loadDirectory(db, profile)
    patch.employees = directory.employees
    patch.departments = directory.departments
  }
  const recordsChanged = changed.attendance || changed.network
  let network = null
  if (recordsChanged) network = await loadNetworkConfig(db)
  if (recordsChanged) {
    patch.records = await loadBootstrapRecords(db, profile, directory, network, now())
  }
  if (changed.network) patch.network = mapNetwork(network, profile.role)
  if (changed.announcement) patch.announcement = await loadAnnouncement(db)
  return { patch, cursor, channels: state.channels, realtimeAvailable: state.ready && state.channels.length > 0, checkedAt }
}

function parseIsoTimestamp(value, field) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw fail(`${field} 必須是 ISO 日期時間。`, 400)
  const text = value.trim()
  if (!text) return null
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/)
  if (!match) throw fail(`${field} 必須是含時區的 ISO 日期時間。`, 400)
  const [, y, mo, d, h, mi, s, , zone, , offsetHourText, offsetMinuteText] = match
  const [year, month, day, hour, minute, second] = [y, mo, d, h, mi, s].map(Number)
  const calendar = new Date(0)
  calendar.setUTCFullYear(year, month - 1, day)
  calendar.setUTCHours(hour, minute, second, 0)
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day
    || calendar.getUTCHours() !== hour || calendar.getUTCMinutes() !== minute || calendar.getUTCSeconds() !== second) {
    throw fail(`${field} 不是有效的日期時間。`, 400)
  }
  if (zone !== 'Z') {
    const offsetHour = Number(offsetHourText)
    const offsetMinute = Number(offsetMinuteText)
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) {
      throw fail(`${field} 的時區格式不正確。`, 400)
    }
  }
  const parsed = new Date(text)
  if (!Number.isFinite(parsed.getTime())) throw fail(`${field} 不是有效的日期時間。`, 400)
  return text
}

function normalizeDepartmentCode(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw fail('departmentCode 格式不正確。', 400)
  const code = value.trim().toUpperCase()
  if (!code || code.length > 32 || !/^[A-Z0-9._-]+$/.test(code)) throw fail('departmentCode 格式不正確。', 400)
  return code
}

export async function handleHistoryQuery(db, profile, input, { now = () => new Date() } = {}) {
  const start = parseIsoTimestamp(input?.start, 'start')
  const end = parseIsoTimestamp(input?.end, 'end')
  if (start && end && timestampNanoseconds(start) > timestampNanoseconds(end)) throw fail('start 不可晚於 end。', 400)
  if (input?.employeeId !== undefined && input.employeeId !== null && input.employeeId !== '' && !isUuid(input.employeeId)) {
    throw fail('employeeId 必須是有效 UUID。', 400)
  }
  if (input?.personal !== undefined && typeof input.personal !== 'boolean') throw fail('personal 必須是布林值。', 400)
  const employeeId = input?.employeeId ? input.employeeId.toLowerCase() : null
  const departmentCode = normalizeDepartmentCode(input?.departmentCode)
  const personal = input?.personal === true

  const directory = await loadDirectory(db, profile)
  const allowedIds = directoryEmployeeIds(directory, profile)
  const allowedSet = allowedIds ? new Set(allowedIds.map((id) => id.toLowerCase())) : null
  const employeeRows = directory.employeeRows
  const employeeRowById = new Map(employeeRows.map((employee) => [employee.id.toLowerCase(), employee]))
  if (profile.id && !employeeRowById.has(profile.id.toLowerCase()) && !GLOBAL_ROLES.has(profile.role)) {
    const own = await oneRow(db.from('profiles').select(EMPLOYEE_COLUMNS).eq('id', profile.id), '員工資料讀取失敗。')
    if (own) {
      employeeRows.push(own)
      employeeRowById.set(own.id.toLowerCase(), own)
      if (allowedSet) allowedSet.add(own.id.toLowerCase())
    }
  }

  const visibleDepartments = new Set(directory.departments.map((department) => String(department.code || '').toUpperCase()))
  if (departmentCode && !visibleDepartments.has(departmentCode)) {
    throw fail(GLOBAL_ROLES.has(profile.role) ? 'departmentCode 不存在。' : '無權查詢此部門的出勤紀錄。', GLOBAL_ROLES.has(profile.role) ? 400 : 403)
  }
  if (personal && employeeId && employeeId !== profile.id.toLowerCase()) throw fail('個人查詢只能指定自己的員工帳號。', 403)

  let selected = employeeRows
  if (allowedSet) selected = selected.filter((employee) => allowedSet.has(employee.id.toLowerCase()))
  if (personal) selected = selected.filter((employee) => employee.id.toLowerCase() === profile.id.toLowerCase())
  if (employeeId) {
    if (!employeeRowById.has(employeeId) || (allowedSet && !allowedSet.has(employeeId))) {
      throw fail('無權查詢此員工的出勤紀錄。', 403)
    }
    selected = selected.filter((employee) => employee.id.toLowerCase() === employeeId)
  }
  if (departmentCode) selected = selected.filter((employee) => String(employeeRowById.get(employee.id.toLowerCase())
    ? (directory.departments.find((department) => department.id === employeeRowById.get(employee.id.toLowerCase()).department_id)?.code || '')
    : '').toUpperCase() === departmentCode)
  if ((personal || employeeId) && selected.length === 0) throw fail('查詢範圍不屬於目前帳號。', 403)
  if (personal && !selected.some((employee) => employee.id.toLowerCase() === profile.id.toLowerCase())) {
    throw fail('個人查詢只能查詢目前登入帳號。', 403)
  }

  const ids = selected.map((employee) => employee.id)
  const network = await loadNetworkConfig(db)
  const rows = await allRows(() => {
    let query = recordQuery(db, profile, ids)
    if (start) query = query.gte('punched_at', start)
    if (end) query = query.lte('punched_at', end)
    return query
  }, '出勤紀錄讀取失敗。')
  const filteredEmployees = selected.map((employee) => mapEmployee(
    employee,
    new Map(directory.departmentRows.map((department) => [department.id, department])),
    profile.role,
    profile.id,
  ))
  return {
    records: rows.map((record) => mapAttendanceRecord(record, network)),
    employees: filteredEmployees,
    checkedAt: now().toISOString(),
  }
}

export async function fetchPunchRecord(db, profile, recordId) {
  if (!isUuid(recordId)) return null
  let result
  try {
    result = await db.from('attendance_records').select(RECORD_COLUMNS)
      .eq('id', recordId).eq('employee_id', profile.id).maybeSingle()
  } catch { return null }
  if (result?.error || !result?.data) return null
  try {
    const network = await loadNetworkConfig(db)
    return mapAttendanceRecord(result.data, network)
  } catch { return null }
}

export { mapAttendanceRecord, loadNetworkConfig, roleScope }
