import { mergeConfirmedPunch } from './cloudSync'
import type { AttendanceRecord, DemoData } from './types'

export type PunchFeedback = { tone: 'success' | 'info' | 'error'; message: string }
export type PunchType = AttendanceRecord['type']
export type PunchReply = { ok: true; recordId: string; record?: AttendanceRecord; warning?: string }
export type PunchFlowResult = 'stored' | 'stored-refresh-failed' | 'not-stored' | 'account-changed'

export interface PunchFlowDependencies {
  write: (type: PunchType, expectedUserId: string) => Promise<PunchReply>
  currentUserId: () => string | null
  getSnapshot: () => DemoData | null
  setSnapshot: (snapshot: DemoData) => void
  invalidatePendingReads: () => void
  refresh: () => Promise<unknown>
  setFeedback: (feedback: PunchFeedback) => void
  formatTime: (value: string) => string
}

function messageFrom(error: unknown) {
  if (error && typeof error === 'object' && 'message' in error
    && typeof error.message === 'string' && error.message) return error.message
  return '刷卡未儲存成功。'
}

export async function executePunchFlow(
  type: PunchType,
  expectedUserId: string,
  dependencies: PunchFlowDependencies,
): Promise<PunchFlowResult> {
  let result: PunchReply
  try {
    result = await dependencies.write(type, expectedUserId)
  } catch (error) {
    if (dependencies.currentUserId() !== expectedUserId) return 'account-changed'
    dependencies.setFeedback({ tone: 'error', message: messageFrom(error) })
    return 'not-stored'
  }

  if (dependencies.currentUserId() !== expectedUserId) return 'account-changed'
  if (!result?.ok || !result.recordId) {
    dependencies.setFeedback({ tone: 'error', message: '伺服器未確認打卡寫入成功；請先確認紀錄，不要連續重試。' })
    return 'not-stored'
  }

  dependencies.invalidatePendingReads()
  const confirmedRecord = result.record?.employeeId === expectedUserId ? result.record : null
  if (confirmedRecord) {
    const current = dependencies.getSnapshot()
    if (current) {
      dependencies.setSnapshot({
        ...current,
        records: mergeConfirmedPunch(current.records, confirmedRecord),
      })
    }
  }

  const time = confirmedRecord ? `（伺服器時間 ${dependencies.formatTime(confirmedRecord.punchedAt)}）` : ''
  dependencies.setFeedback({
    tone: 'success',
    message: `${type === 'check_in' ? '上班' : '下班'}打卡成功${time}，已儲存至雲端。`,
  })

  try {
    await dependencies.refresh()
    return 'stored'
  } catch {
    if (dependencies.currentUserId() !== expectedUserId) return 'account-changed'
    dependencies.setFeedback({
      tone: 'info',
      message: '刷卡已儲存至雲端，但畫面更新失敗；請重新整理查看，不需要重刷。',
    })
    return 'stored-refresh-failed'
  }
}
