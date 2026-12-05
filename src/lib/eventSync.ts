export const FULL_SYNC_INTERVAL = 5 * 60 * 1000
export const EVENT_DEBOUNCE = 350

export interface SyncEventTarget {
  addEventListener: (name: string, callback: () => void) => void
  removeEventListener: (name: string, callback: () => void) => void
}

export function startSyncSchedule(options: {
  windowTarget: SyncEventTarget
  documentTarget: SyncEventTarget
  visible: () => boolean
  refresh: (force: boolean) => Promise<unknown>
  setTimeout: (callback: () => void, delay: number) => unknown
  clearTimeout: (timer: unknown) => void
  setInterval: (callback: () => void, delay: number) => unknown
  clearInterval: (timer: unknown) => void
}) {
  let stopped = false
  let timer: unknown = null
  let running = false
  let dirty = false
  const flush = async () => {
    timer = null
    if (stopped || !options.visible() || running) return
    running = true
    dirty = false
    try { await options.refresh(false) }
    finally {
      running = false
      if (dirty && !stopped) schedule()
    }
  }
  const schedule = () => {
    if (stopped) return
    dirty = true
    if (!options.visible() || timer !== null || running) return
    timer = options.setTimeout(() => { void flush() }, EVENT_DEBOUNCE)
  }
  const resume = () => schedule()
  options.windowTarget.addEventListener('focus', resume)
  options.windowTarget.addEventListener('online', resume)
  options.documentTarget.addEventListener('visibilitychange', resume)
  const interval = options.setInterval(resume, FULL_SYNC_INTERVAL)
  return {
    changed: () => schedule(),
    reconnected: resume,
    stop: () => {
      stopped = true
      if (timer !== null) options.clearTimeout(timer)
      options.clearInterval(interval)
      options.windowTarget.removeEventListener('focus', resume)
      options.windowTarget.removeEventListener('online', resume)
      options.documentTarget.removeEventListener('visibilitychange', resume)
    },
  }
}
