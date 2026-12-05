import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

function loadTypeScript(relativePath) {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
  const output = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const module = { exports: {} }
  vm.runInNewContext(output, { module, exports: module.exports, setTimeout, clearTimeout, setInterval, clearInterval })
  return module.exports
}

const { mergeSyncReply, mergeConfirmedPunch } = loadTypeScript('../src/lib/cloudSync.ts')
const { startSyncSchedule, FULL_SYNC_INTERVAL, EVENT_DEBOUNCE } = loadTypeScript('../src/lib/eventSync.ts')

const baseline = {
  employees: [{ id: 'self', name: '本人' }], departments: [], records: [{ id: 'r1', punchedAt: '2026-12-04T01:00:00Z' }],
  network: { mode: 'strict', allowedIps: [] }, announcement: { format: 'text', items: ['A'] },
}
const cursor = { scope: 'employee:self', versions: { metadata: '1', attendance: '1', network: '1', announcement: '1' } }
const patch = { records: [{ id: 'r2', punchedAt: '2026-12-04T02:00:00Z' }] }
const merged = mergeSyncReply(baseline, cursor, { patch, cursor, channels: ['attendance:user:self'], realtimeAvailable: true, checkedAt: '2026-12-04T02:00:00Z' })
assert.equal(merged.records[0].id, 'r2')
assert.equal(merged.employees[0].id, 'self')
assert.equal(merged.network.mode, 'strict')
assert.throws(() => mergeSyncReply(baseline, cursor, { patch, cursor: { ...cursor, scope: 'manager:dept2' }, channels: [], realtimeAvailable: false, checkedAt: 'x' }), /完整授權快照/)
const sorted = mergeConfirmedPunch(baseline.records, { id: 'r1', punchedAt: '2026-12-04T03:00:00Z' })
assert.equal(sorted.length, 1)
assert.equal(sorted[0].punchedAt, '2026-12-04T03:00:00Z')

class Target {
  listeners = new Map()
  addEventListener(name, callback) { const set = this.listeners.get(name) ?? new Set(); set.add(callback); this.listeners.set(name, set) }
  removeEventListener(name, callback) { this.listeners.get(name)?.delete(callback) }
  emit(name) { for (const callback of this.listeners.get(name) ?? []) callback() }
}
const timeouts = []
const intervals = []
const setFakeTimeout = (callback, delay) => { const timer = { callback, delay, cleared: false }; timeouts.push(timer); return timer }
const clearFakeTimeout = timer => { timer.cleared = true }
const setFakeInterval = (callback, delay) => { const timer = { callback, delay, cleared: false }; intervals.push(timer); return timer }
const clearFakeInterval = timer => { timer.cleared = true }
let visible = false
const calls = []
const windowTarget = new Target()
const documentTarget = new Target()
const schedule = startSyncSchedule({
  windowTarget, documentTarget, visible: () => visible,
  refresh: async force => { calls.push(force) },
  setTimeout: setFakeTimeout, clearTimeout: clearFakeTimeout,
  setInterval: setFakeInterval, clearInterval: clearFakeInterval,
})
assert.equal(intervals[0].delay, FULL_SYNC_INTERVAL)
assert.equal(FULL_SYNC_INTERVAL, 300000)
schedule.changed()
assert.equal(timeouts.length, 0, 'hidden pages must not schedule a request')
visible = true
documentTarget.emit('visibilitychange')
assert.equal(timeouts.at(-1).delay, EVENT_DEBOUNCE)
schedule.changed()
assert.equal(timeouts.filter(timer => !timer.cleared).length, 1, 'events coalesce to one request')
timeouts.at(-1).callback()
await new Promise(resolve => setImmediate(resolve))
assert.deepEqual(calls, [false], 'foreground resume checks versions and fetches only changed domains')
intervals[0].callback()
timeouts.at(-1).callback()
await new Promise(resolve => setImmediate(resolve))
assert.deepEqual(calls, [false, false], 'five-minute heartbeat checks versions without forcing a full snapshot')
schedule.changed()
assert.equal(timeouts.at(-1).delay, EVENT_DEBOUNCE)
schedule.stop()
assert.equal(intervals[0].cleared, true)
assert.equal([...windowTarget.listeners.values()].flatMap(set => [...set]).length, 0)
console.log(JSON.stringify({ passed: true, checks: ['scope replacement', 'partial patch', 'punch dedupe', 'hidden tab', 'event debounce', 'five-minute fallback', 'cleanup'], writes: 0 }))
