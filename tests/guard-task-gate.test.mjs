// guard 0.7.3：task_brief 开工硬闸 + task-state 过期作废/fallback 放开
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-gate-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp
process.env.APPDATA = path.join(tmp, 'AppData', 'Roaming')
process.env.DSH_HOME = path.join(tmp, '.dsh')
fs.mkdirSync(process.env.DSH_HOME, { recursive: true })

const pending = await import('../lib/pending.js')
const paths = await import('../lib/paths.js')

const brief = {
  goal: '测试任务：给 guard 开工闸写回归',
  where: 'tests/guard-task-gate.test.mjs',
  done: '无卡拦截、有卡放行',
  sessionId: 'sess-gate-test',
}

test('开工硬闸：复杂的无卡 write/edit/apply_patch 被拦，有卡放行，读工具不拦', () => {
  pending.clearTaskState()
  for (const tool of ['write', 'edit', 'apply_patch']) {
    const reason = pending.taskBriefGate(tool, '', { complex: true })
    assert.ok(reason && reason.includes('task_brief'), `${tool} 无卡应拦`)
    assert.equal(pending.taskBriefGate(tool, '', { complex: false }), null, `${tool} 轻量无卡应放行`)
  }
  assert.equal(pending.taskBriefGate('read'), null)
  assert.equal(pending.taskBriefGate('task_like_other'), null)

  pending.writeTaskState(brief)
  for (const tool of ['write', 'edit', 'apply_patch']) assert.equal(pending.taskBriefGate(tool), null)
  assert.equal(pending.readTaskState().goal, brief.goal)
})

test('task-state 超过 24h 自动作废；旧卡不再挡 fallback，新改动能写 pending', () => {
  pending.clearTaskState()
  pending.clearPending()
  const now = Date.now()
  pending.writeTaskState(brief)
  assert.ok(fs.existsSync(pending.TASK_STATE_FILE))

  // 造一张跨天的旧卡：删掉 updatedAt 后只看 startedAt
  const raw = JSON.parse(fs.readFileSync(pending.TASK_STATE_FILE, 'utf8'))
  raw.startedAt = now - pending.TASK_STATE_MAX_AGE_MS - 1000
  delete raw.updatedAt
  fs.writeFileSync(pending.TASK_STATE_FILE, JSON.stringify(raw), 'utf8')

  assert.equal(pending.readTaskState(now), null, '过期的 task-state 应作废')
  assert.equal(fs.existsSync(pending.TASK_STATE_FILE), false, '过期文件应被清掉')
  assert.ok(pending.taskBriefGate('write', '', { complex: true }), '过期卡不能当免死金牌')

  // 清理过一个过期 reset 后，最近 15 分钟有 mutation 的话 fallback 应能写 pending
  const sid = 'sess-gate-fallback'
  fs.mkdirSync(paths.LEDGER_DIR, { recursive: true })
  fs.writeFileSync(
    path.join(paths.LEDGER_DIR, sid + '.events.jsonl'),
    JSON.stringify({ kind: 'mutation', tool: 'write', target: 'C:/tmp/fallback-deliverable.md', t: Date.now() }) + '\n',
    'utf8',
  )
  pending.writeFallbackPending({ agent: { id: sid } }, () => {})
  const p = pending.readPending()
  assert.ok(p && p.sessionId === sid)
  assert.match(p.goal, /重启前有未收尾的改动/)
  assert.ok(fs.existsSync(pending.TASK_STATE_FILE), 'fallback 应重新写 task-state')
})

test('未过期的 task-state 仍会挡住 fallback，避免重复生成 pending', () => {
  pending.clearTaskState()
  pending.clearPending()
  pending.writeTaskState(brief)
  const sid = 'sess-gate-fallback'
  fs.mkdirSync(paths.LEDGER_DIR, { recursive: true })
  fs.writeFileSync(
    path.join(paths.LEDGER_DIR, sid + '.events.jsonl'),
    JSON.stringify({ kind: 'mutation', tool: 'write', target: 'C:/tmp/not-overwrite.md', t: Date.now() }) + '\n',
    'utf8',
  )
  pending.writeFallbackPending({ agent: { id: sid } }, () => {})
  assert.equal(pending.readPending(), null, '有未过期 task-state 时不该写 fallback pending')
  pending.clearTaskState()
  pending.clearPending()
})

test('0.7.4：每轮画像刷新 updatedAt 不能给 task-state 续期（过期只看 startedAt）', () => {
  pending.clearTaskState()
  const now = Date.now()
  pending.writeTaskState(brief)
  const raw = JSON.parse(fs.readFileSync(pending.TASK_STATE_FILE, 'utf8'))
  raw.startedAt = now - pending.TASK_STATE_MAX_AGE_MS - 1000
  raw.updatedAt = now
  fs.writeFileSync(pending.TASK_STATE_FILE, JSON.stringify(raw), 'utf8')
  assert.equal(pending.isTaskStateStale(raw, now), true, 'updatedAt 再新也不能续期')
  assert.equal(pending.updateTaskRoundProfile({ primary: 'debug' }), false, '过期卡不能被每轮画像更新复活')
  assert.equal(fs.existsSync(pending.TASK_STATE_FILE), false, '过期卡应被清掉')
  pending.clearTaskState()
  pending.clearPending()
})

test('pre-execute 实际挂钩：无卡 write 被 deny，task_brief 之后放行', async () => {
  pending.clearTaskState()
  const index = await import('../lib/index.js')
  const handlers = new Map()
  const disposers = []
  const ctx = {
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    on(name, fn) { handlers.set(name, fn); return () => {} },
    inject() { return () => {} },
    get() { return undefined },
    tools: { register(def) { return () => {} }, guard(fn) { return () => {} } },
    systemPrompt: { section() { return () => {} } },
    webServer: { register(def) { return () => {} } },
    logger: { info() {}, warn() {}, error() {} },
  }
  index.apply(ctx)
  const pre = handlers.get('tools/pre-execute')
  assert.ok(pre, '应注册 tools/pre-execute')
  const target = path.join(tmp, '.dsh', 'plugins', 'gate-target.js')
  const exec = { name: 'write', arguments: { file_path: target, content: 'x' }, agent: { session: { id: 'sess-gate-hook' } } }
  const next = async () => ({ kind: 'pass' })
  const denied = await pre(exec, next)
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /task_brief/)

  pending.writeTaskState({ ...brief, sessionId: 'sess-gate-hook' })
  const allowed = await pre({ ...exec, arguments: { file_path: target, content: 'x' } }, next)
  assert.deepEqual(allowed, { kind: 'pass' })
  for (const d of disposers) { try { d() } catch { /* ignore */ } }
  pending.clearTaskState()
  pending.clearPending()
})
