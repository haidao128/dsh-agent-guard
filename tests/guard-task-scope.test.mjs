// guard 0.7.7：开工闸只拦复杂无卡写；task 卡绑会话；自动记 task-miss；任意重启续跑；总开关停用 task 工具
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-scope-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp
process.env.APPDATA = path.join(tmp, 'AppData', 'Roaming')
process.env.DSH_HOME = path.join(tmp, '.dsh')
fs.mkdirSync(process.env.DSH_HOME, { recursive: true })

const pending = await import('../lib/pending.js')
const paths = await import('../lib/paths.js')
const core = await import('../lib/core.js')
const taskguard = await import('../lib/taskguard.js')

const brief = {
  goal: '测试任务：guard 0.7.7 任务卡范围与漏判',
  where: 'tests/guard-task-scope.test.mjs',
  done: '轻量放行、复杂拦、漏判记账',
  sessionId: 'sess-scope-test',
}

test('0.7.7：无卡只拦复杂写；task-state 绑会话', () => {
  pending.clearTaskState()
  assert.equal(pending.taskBriefGate('write', 's1', { complex: false }), null)
  assert.ok(pending.taskBriefGate('write', 's1', { complex: true })?.includes('task_brief'))
  assert.ok(pending.taskBriefGate('edit', 's1', { complex: true }))
  assert.ok(pending.taskBriefGate('apply_patch', 's1', { complex: true }))
  assert.equal(pending.taskBriefGate('read', 's1', { complex: true }), null)

  pending.writeTaskState({ ...brief, sessionId: 's1' })
  assert.equal(pending.taskBriefGate('write', 's1', { complex: true }), null, '本会话卡放行')
  assert.match(pending.taskBriefGate('write', 's2', { complex: true }) || '', /不是当前会话/)
  assert.equal(pending.taskBriefGate('write', 's2', { complex: false }), null, '别的会话的卡不拦轻量写')
  pending.clearTaskState()
})

test('looksComplexExec：轻量 md 不复杂，代码/插件路径、多文件 patch、大内容才复杂', () => {
  const md = { name: 'write', arguments: { file_path: path.join(tmp, 'note.md'), content: 'hello' } }
  assert.equal(pending.looksComplexExec(md), false)
  assert.equal(pending.looksComplexExec({ ...md, arguments: { ...md.arguments, file_path: path.join(tmp, 'a.js') } }), true)
  assert.equal(pending.looksComplexExec({ ...md, arguments: { ...md.arguments, file_path: path.join(tmp, '.dsh', 'x.md') } }), true)
  assert.equal(pending.looksComplexExec({ name: 'read', arguments: md.arguments }), false)
  const two = '*** Begin Patch\n*** Update File: a.md\n@@\n-a\n+b\n*** Update File: b.md\n@@\n-a\n+b\n*** End Patch\n'
  assert.equal(pending.looksComplexExec({ name: 'apply_patch', arguments: { input: two } }), true)
  assert.equal(pending.looksComplexExec({ ...md, arguments: { ...md.arguments, content: 'x'.repeat(2001) } }), true)
})

test('isNewGuardProcess：同进程不重复判新；实例文件变了会判新', () => {
  const f = path.join(paths.GUARD_DIR, 'guard-instance.json')
  try { fs.rmSync(f, { force: true }) } catch { /* ignore */ }
  assert.equal(pending.isNewGuardProcess(), true)
  assert.equal(pending.isNewGuardProcess(), false)
  const cur = JSON.parse(fs.readFileSync(f, 'utf8'))
  fs.writeFileSync(f, JSON.stringify({ ...cur, pid: cur.pid + 1 }), 'utf8')
  assert.equal(pending.isNewGuardProcess(), true)
})

test('task_check 盖 lastCheckAt；task-state 续期只靠 task_brief', () => {
  pending.clearTaskState()
  pending.writeTaskState(brief)
  assert.ok(pending.markTaskChecked())
  const t = pending.readTaskState()
  assert.ok(Number(t.lastCheckAt) > 0)
  pending.clearTaskState()
})

test('pre-execute：轻量无卡写顺利通过；连续第 3 次无卡写被拦并自动记 task-miss；task_brief 后放行', async () => {
  pending.clearTaskState()
  pending.clearPending()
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
  const sid = 'sess-scope-hook'
  const exec = (file, content = 'x') => ({
    name: 'write', callId: 'c-' + Math.random(), arguments: { file_path: file, content }, agent: { session: { id: sid } },
  })
  const lightFile = path.join(tmp, 'light.md')
  assert.equal((await pre(exec(lightFile), next)).kind, 'pass')
  assert.equal((await pre(exec(lightFile), next)).kind, 'pass')
  const third = await pre(exec(lightFile), next)
  assert.equal(third.kind, 'deny', '连续第 3 次无卡写应按复杂拦')
  assert.match(third.reason, /task_brief/)
  const eventFile = path.join(paths.LEDGER_DIR, sid + '.events.jsonl')
  for (let i = 0; i < 40 && !fs.existsSync(eventFile); i++) await new Promise((r) => setTimeout(r, 50))
  const events = fs.readFileSync(eventFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  const miss = events.find((e) => e.kind === 'task-miss' && e.type === 'MISSING_TASK_BRIEF')
  assert.ok(miss, '自动写的 task-miss 应进账本')
  assert.equal(events.filter((e) => e.kind === 'block' && e.reason === 'MISSING_TASK_BRIEF').length >= 1, true)

  pending.writeTaskState({ ...brief, sessionId: sid })
  const allowed = await pre(exec(lightFile), next)
  assert.equal(allowed.kind, 'pass', 'task_brief 之后放行')
  pending.clearTaskState()
  pending.clearPending()
  for (const d of disposers) { try { d() } catch { /* ignore */ } }
})

test('总开关关闭：registerTaskTools 注册的 task_brief/task_close 不执行、不写账本', async () => {
  const prev = fs.existsSync(paths.GUARD_CONFIG) ? fs.readFileSync(paths.GUARD_CONFIG, 'utf8') : null
  fs.mkdirSync(paths.GUARD_DIR, { recursive: true })
  fs.writeFileSync(paths.GUARD_CONFIG, JSON.stringify({ enabled: false }), 'utf8')
  assert.equal(core.guardEnabled(), false)
  const defs = []
  taskguard.registerTaskTools({ tools: { register(def) { defs.push(def); return () => {} } } }, { ledger: { append() { throw new Error('不应写账本') } } }, () => {})
  const briefDef = defs.find((d) => d.name === 'task_brief')
  assert.ok(briefDef)
  const out = await briefDef.execute({ goal: 'x', where: 'x', done: 'x', existing: 'x' }, { agent: { session: { id: 's' } } })
  assert.match(String(out), /总开关已关闭/)
  if (prev === null) fs.rmSync(paths.GUARD_CONFIG, { force: true })
  else fs.writeFileSync(paths.GUARD_CONFIG, prev, 'utf8')
})
