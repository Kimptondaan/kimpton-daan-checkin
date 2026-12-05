import type { AttendanceRecord, DemoData, Employee } from './types'

export interface SyncCursor {
  scope: string
  versions: Record<'metadata' | 'attendance' | 'network' | 'announcement', string>
}

export interface SyncReply {
  patch: Partial<DemoData>
  cursor: SyncCursor
  channels: string[]
  realtimeAvailable: boolean
  checkedAt: string
}

export interface HistoryQuery {
  start?: string
  end?: string
  employeeId?: string
  departmentCode?: string
  personal?: boolean
}

export interface HistoryReply {
  records: AttendanceRecord[]
  employees: Employee[]
  checkedAt: string
}

export function mergeSyncReply(current: DemoData | null, previous: SyncCursor | null, reply: SyncReply): DemoData {
  const replacement = !current || !previous || previous.scope !== reply.cursor.scope
  if (replacement && (!reply.patch.employees || !reply.patch.departments || !reply.patch.records || !reply.patch.network || !reply.patch.announcement)) {
    throw new Error('同步範圍已變更，伺服器未提供完整授權快照；請重新登入。')
  }
  return { ...(replacement ? {} : current), ...reply.patch } as DemoData
}

export function mergeConfirmedPunch(records: AttendanceRecord[], record: AttendanceRecord): AttendanceRecord[] {
  return [record, ...records.filter(item => item.id !== record.id)]
    .sort((a, b) => b.punchedAt.localeCompare(a.punchedAt) || a.id.localeCompare(b.id))
}
