// guard 0.7.8：错题 14 天冷归档、corrected 连续成功、task_close verify 必填、shell 写闸、fail-closed
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-closure-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp
process.env.APPDATA = path.join(tmp, 'AppData', 'Roaming')
process.env.DSH_HOME = path.join(tmp, '.dsh')
fs.mkdirSync(process.env.DSH_HOME, { recursive: true })

const pending = await import('../lib/pending.js')
const paths = await import('../lib/paths.js')
const mistakes = await import('../lib/mistakes.js')
const taskguard = await import('../lib/taskguard.js')
const { Ledger } = await import('../lib/ledger.js')

const DAY = 24 * 60 * 60 * 1000

test('0.7.8 reviewMistakes：confirmed 满 14 天冷归档、corrected 30 天归档、冻结不动', () => {
  const now = Date.parse('2026-12-29T00:00:00Z')
  const db = {
    records: [
      { type: 'T1', ruleId: 'R1', state: 'confirmed', lastAt: new Date(now - 15 * DAY).toISOString() },
      { type: 'T2', ruleId: 'R2', state: 'confirmed', lastAt: new Date(now - 13 * DAY).toISOString() },
      { type: 'T3', ruleId: 'R3', state: 'corrected', lastAt: new Date(now - 31 * DAY).toISOString() },
      { type: 'T4', ruleId: 'R4', state: 'confirmed', lastAt: new Date(now - 20 * DAY).toISOString() },
      { type: 'T5', ruleId: 'R5', state: 'archived' },
    ],
  }
  const changed = mistakes.reviewMistakes(db, now, { frozenRuleIds: new Set(['R4']) })
  assert.equal(changed, 2)
  assert.equal(db.records[0].state, 'archived')
  assert.equal(db.records[0].archiveReason, 'confirmed-stale-14d')
  assert.equal(db.records[1].state, 'confirmed')
  assert.equal(db.records[2].state, 'archived')
  assert.equal(db.records[2].archiveReason, 'corrected-stale-30d')
  assert.equal(db.records[3].state, 'confirmed', '冻结规则不动')
})

test('0.7.8 markSuccess：corrected 也可继续 successStreak，达 3 转 archived', () => {
  const db = { records: [{ type: 'T', ruleId: 'R', state: 'confirmed', successStreak: 0, lastAt: new Date().toISOString() }] }
  mistakes.markSuccess(db, 'T', 'R')
  assert.equal(db.records[0].state, 'corrected')
  mistakes.markSuccess(db, 'T', 'R')
  assert.equal(db.records[0].state, 'corrected')
  mistakes.markSuccess(db, 'T', 'R')
  assert.equal(db.records[0].state, 'archived')
  assert.equal(db.records[0].archiveReason, 'success-streak')
})

test('0.7.8 looksLikeShellWriteExec：只拦明显写操作，纯读放行', () => {
  const sh = (cmd, name = 'pwsh') => ({ name, arguments: { command: cmd } })
  assert.equal(pending.looksLikeShellWriteExec(sh('Get-Content foo.txt')), false)
  assert.equal(pending.looksLikeShellWriteExec(sh('Get-ChildItem | Select-Object Name')), false)
  assert.equal(pending.looksLikeShellWriteExec(sh('Set-Content foo.txt hi')), true)
  assert.equal(pending.looksLikeShellWriteExec(sh('echo hi > out.txt')), true)
  assert.equal(pending.looksLikeShellWriteExec(sh('Remove-Item foo.txt')), true)
  assert.equal(pending.looksLikeShellWriteExec(sh('git status')), false)
  assert.equal(pending.looksLikeShellWriteExec(sh('git apply x.patch')), true)
  assert.equal(pending.looksLikeShellWriteExec({ name: 'run_code', arguments: { code: "fs.writeFileSync('a.txt','x')" } }), true)
  assert.equal(pending.looksLikeShellWriteExec({ name: 'run_code', arguments: { code: 'console.log(1 + 1)' } }), false)
  assert.equal(pending.looksLikeShellWriteExec({ name: 'write', arguments: { file_path: 'a.txt', content: 'x' } }), false)
  assert.equal(pending.looksComplexExec(sh('Set-Content foo.txt hi')), true)
  assert.equal(pending.looksComplexExec(sh('Get-Content foo.txt')), false)
  assert.ok(pending.taskBriefGate('pwsh', 's1', { complex: true, shellWrite: true })?.includes('task_brief'))
  assert.equal(pending.taskBriefGate('pwsh', 's1', { complex: true, shellWrite: false }), null)
})

test('0.7.8 task_close：lite/full verify 必填（空或 ok:null 拒绝并保留 task-state），none 不变', async () => {
  const defs = []
  taskguard.registerTaskTools({ tools: { register(def) { defs.push(def); return () => {} } } }, { ledger: new Ledger() }, () => {})
  const close = defs.find((d) => d.name === 'task_close')
  const exec = { agent: { session: { header: { cwd: path.join(tmp, '.dsh-qqbot', 'workspace') }, id: 'sess-closure' } } }
  pending.clearTaskState()
  pending.writeTaskState({ goal: '测试 task_close verify', where: 'local', done: 'verify', existing: 'x', sessionId: 'sess-closure' })
  await assert.rejects(
    () => close.execute({ mode: 'lite', summary: '空 verify' }, exec),
    /VERIFY_REQUIRED/,
  )
  assert.ok(pending.readTaskState(), '拒绝后 task-state 应保留')
  await assert.rejects(
    () => close.execute({ mode: 'lite', summary: 'ok 空', verify: [{ item: '画像自检：x', ok: null, evidence: '' }] }, exec),
    /VERIFY_REQUIRED/,
  )
  assert.ok(pending.readTaskState(), 'ok:null 不算自检，task-state 应保留')
  const okOut = String(await close.execute({
    mode: 'lite', summary: '自检通过',
    verify: [{ item: '测试自检', ok: true, evidence: 'ok' }],
  }, exec))
  assert.match(okOut, /收尾卡/)
  assert.equal(pending.readTaskState(), null, '自检通过后才清 task-state')
  pending.writeTaskState({ goal: 'none 收尾', where: 'x', done: 'x', existing: 'x', sessionId: 'sess-closure' })
  const noneOut = String(await close.execute({ mode: 'none', summary: '无副作用' }, exec))
  assert.match(noneOut, /收尾卡/)
  assert.equal(pending.readTaskState(), null)
})

test('0.7.8 pre-execute：shell 写无卡被拦，有卡放行；内部错误对写 fail-closed、只读放行', async () => {
  fs.mkdirSync(paths.GUARD_DIR, { recursive: true })
  fs.writeFileSync(paths.GUARD_CONFIG, JSON.stringify({ enabled: true, rulesMode: 'v9' }), 'utf8')
  pending.clearTaskState()
  const index = await import('../lib/index.js')
  const handlers = new Map()
  const disposers = []
  const ctx = {
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    on(name, fn) { handlers.set(name, fn); return () => {} },
    inject() { return () => {} },
    get() { return undefined },
    tools: { register() { return () => {} }, guard() { return () => {} } },
    systemPrompt: { section() { return () => {} } },
    webServer: { register() { return () => {} } },
    logger: { info() {}, warn() {}, error() {} },
  }
  index.apply(ctx)
  const pre = handlers.get('tools/pre-execute')
  const next = async () => ({ kind: 'pass' })
  const sid = 'sess-shell-gate'
  const mk = (command, name = 'pwsh') => ({
    name, callId: 'c-' + Math.random(), arguments: { command },
    agent: { session: { id: sid, header: { cwd: path.join(tmp, '.dsh-qqbot', 'workspace') } } },
  })
  assert.equal((await pre(mk('Get-Content foo.txt'), next)).kind, 'pass', '纯读 shell 放行')
  const blocked = await pre(mk('Set-Content out.txt hi'), next)
  assert.equal(blocked.kind, 'deny', '无卡 shell 写被拦')
  assert.match(blocked.reason, /task_brief/)
  pending.writeTaskState({ goal: '测试 shell 闸', where: 'tmp', done: 'x', existing: 'x', sessionId: sid })
  assert.notEqual((await pre(mk('Set-Content out.txt hi'), next)).kind, 'deny', '有卡后放行')
  pending.clearTaskState()
  pending.writeTaskState({ goal: '测试 fail-closed', where: 'tmp', done: 'x', existing: 'x', sessionId: sid })
  const boom = {
    name: 'write', callId: 'c-boom', arguments: { file_path: path.join(tmp, 'x.md'), content: 'x' },
    agent: { session: { id: sid, header: {} } },
  }
  Object.defineProperty(boom.agent.session.header, 'cwd', { get() { throw new Error('boom-cwd') } })
  const failWrite = await pre(boom, next)
  assert.equal(failWrite.kind, 'deny', '内部错误时写操作 fail-closed')
  assert.match(failWrite.reason, /fail-closed/)
  const boomRead = {
    name: 'read', callId: 'c-boom-read', arguments: { file_path: path.join(tmp, 'x.md') },
    agent: { session: { id: sid, header: {} } },
  }
  Object.defineProperty(boomRead.agent.session.header, 'cwd', { get() { throw new Error('boom-cwd') } })
  assert.equal((await pre(boomRead, next)).kind, 'pass', '内部错误时只读仍放行')
  pending.clearTaskState()
  for (const d of disposers) { try { d() } catch { /* ignore */ } }
})
