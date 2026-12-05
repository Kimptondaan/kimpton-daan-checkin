import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

function loadTypeScript(relativePath, requiredModules = {}) {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
  const output = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const module = { exports: {} }
  vm.runInNewContext(output, {
    module, exports: module.exports,
    require: name => {
      if (Object.hasOwn(requiredModules, name)) return requiredModules[name]
      throw new Error(`Unexpected module ${name}`)
    },
  })
  return module.exports
}

const cloudSync = loadTypeScript('../src/lib/cloudSync.ts')
const { executePunchFlow } = loadTypeScript('../src/lib/punchFlow.ts', { './cloudSync': cloudSync })
const actorId = 'actor-1'
const initial = {
  employees: [{ id: actorId }], departments: [], records: [{ id: 'old', employeeId: actorId, punchedAt: '2026-12-03T23:00:00Z' }],
  network: { mode: 'strict', allowedIps: [] }, announcement: { format: 'text', items: [] },
}
const serverRecord = { id: 'new', employeeId: actorId, type: 'check_in', punchedAt: '2026-12-04T01:02:03Z' }
const serverReply = { ok: true, recordId: serverRecord.id, record: serverRecord }
const tick = () => new Promise(resolve => setImmediate(resolve))

function setup(overrides = {}) {
  let currentUser = actorId
  let snapshot = structuredClone(initial)
  let feedback = null
  const calls = []
  const dependencies = {
    write: async (...args) => { calls.push(['write', ...args]); return serverReply },
    currentUserId: () => currentUser,
    getSnapshot: () => snapshot,
    setSnapshot: value => { snapshot = value; calls.push(['snapshot', value.records[0]?.id]) },
    invalidatePendingReads: () => calls.push(['invalidate']),
    refresh: async () => { calls.push(['refresh']) },
    setFeedback: value => { feedback = value; calls.push(['feedback', value.tone]) },
    formatTime: value => `台北時間 ${value.slice(11, 19)}`,
    ...overrides,
  }
  return { dependencies, calls, get snapshot() { return snapshot }, get feedback() { return feedback }, set currentUser(value) { currentUser = value } }
}

test('successful punch immediately merges the server row and confirms it before catch-up finishes', async () => {
  let finishRefresh
  const harness = setup()
  harness.dependencies.refresh = () => {
    harness.calls.push(['refresh'])
    return new Promise(resolve => { finishRefresh = resolve })
  }
  const pending = executePunchFlow('check_in', actorId, harness.dependencies)
  await tick()
  assert.equal(harness.snapshot.records[0].id, 'new')
  assert.equal(harness.snapshot.records.filter(record => record.id === 'new').length, 1)
  assert.deepEqual(harness.calls.slice(0, 4).map(call => call[0]), ['write', 'invalidate', 'snapshot', 'feedback'])
  assert.equal(harness.feedback.tone, 'success')
  assert.match(harness.feedback.message, /伺服器時間 台北時間 01:02:03.*已儲存至雲端/)
  assert.equal(harness.calls.at(-1)[0], 'refresh')
  finishRefresh()
  assert.equal(await pending, 'stored')
})

test('a failed catch-up never changes a confirmed write into a failed punch or asks to repunch', async () => {
  const harness = setup({ refresh: async () => { throw new Error('network offline') } })
  assert.equal(await executePunchFlow('check_out', actorId, harness.dependencies), 'stored-refresh-failed')
  assert.equal(harness.feedback.tone, 'info')
  assert.match(harness.feedback.message, /刷卡已儲存至雲端/)
  assert.match(harness.feedback.message, /不需要重刷/)
})

test('an unconfirmed write returns an explicit error without updating the current snapshot', async () => {
  const harness = setup({ write: async () => { throw new Error('網路檢查失敗') } })
  assert.equal(await executePunchFlow('check_in', actorId, harness.dependencies), 'not-stored')
  assert.equal(harness.snapshot.records[0].id, 'old')
  assert.equal(harness.feedback.tone, 'error')
  assert.match(harness.feedback.message, /網路檢查失敗/)
  assert.equal(harness.calls.some(call => call[0] === 'refresh'), false)
})

test('a mismatched employee row cannot be merged or lend its timestamp to the success message', async () => {
  const foreign = { ...serverRecord, employeeId: 'other-employee', punchedAt: '2030-01-01T00:00:00Z' }
  const harness = setup({ write: async () => ({ ...serverReply, record: foreign }) })
  assert.equal(await executePunchFlow('check_in', actorId, harness.dependencies), 'stored')
  assert.equal(harness.snapshot.records[0].id, 'old')
  assert.equal(harness.feedback.tone, 'success')
  assert.doesNotMatch(harness.feedback.message, /2030|伺服器時間/)
  assert.match(harness.feedback.message, /打卡成功.*已儲存至雲端/)
})

test('a response arriving after account switch is ignored and does not tell another user they punched', async () => {
  const harness = setup({ write: async () => { harness.currentUser = 'next-account'; return serverReply } })
  assert.equal(await executePunchFlow('check_in', actorId, harness.dependencies), 'account-changed')
  assert.equal(harness.snapshot.records[0].id, 'old')
  assert.equal(harness.feedback, null)
  assert.equal(harness.calls.some(call => call[0] === 'refresh'), false)
})
