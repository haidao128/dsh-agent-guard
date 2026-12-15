// tests/guard-autonomous.test.mjs — v4.1 自动闭环单测（隔离 HOME，不碰真实 ~/.dsh-agent-guard）
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-auto-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp
process.env.APPDATA = path.join(tmp, 'AppData', 'Roaming')
process.env.LOCALAPPDATA = path.join(tmp, 'AppData', 'Local')
process.env.DSH_HOME = path.join(tmp, '.dsh')
process.env.DSH_AGENT_GUARD_QQ_OPENID = ''
const guardDir = path.join(tmp, '.dsh-agent-guard')
for (const d of [guardDir, process.env.DSH_HOME, path.join(tmp, '.dsh-qqbot', 'workspace'), path.join(tmp, '.memory')]) {
  fs.mkdirSync(d, { recursive: true })
}

const autonomy = await import('../lib/autonomy.js')
const core = await import('../lib/core.js')

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.now()
const GUARD_JSON = path.join(guardDir, 'guard.json')
const AUTONOMY_FILE = path.join(guardDir, 'autonomy.json')
const NOTICES_FILE = path.join(guardDir, 'notices.json')

function resetGuard() {
  for (const f of [GUARD_JSON, AUTONOMY_FILE, NOTICES_FILE, path.join(guardDir, 'rules.json'), path.join(guardDir, 'rules-l4.json'), path.join(guardDir, 'rules.l4.json')]) {
    try { fs.rmSync(f, { force: true }) } catch { /* ignore */ }
  }
  core.resetAutoPolicyCache()
}
const writeGuard = (obj) => fs.writeFileSync(GUARD_JSON, JSON.stringify(obj), 'utf8')
const writeAutonomy = (obj) => fs.writeFileSync(AUTONOMY_FILE, JSON.stringify(obj), 'utf8')
const baseState = (over = {}) => ({ version: 1, policy: {}, history: [], streak: {}, conservative: false, lastEvalAt: 0, quota: { day: '', dayCount: 0 }, ...over })

const mkHit = (kind, callId, ruleId, action, t) => ({
  eventId: `ev-${callId}-${ruleId}-${t}`, kind, t, sessionId: 's-auto', callId,
  hits: [{ ruleId, action }],
})
const mkOutcome = (callId, ruleId, label, t) => ({
  eventId: `out-${callId}-${ruleId}-${t}-${label}`, kind: 'outcome', t, sessionId: 's-auto',
  callId, ruleId, label, source: 'human', phase: 'human',
})
const mkResult = (callId, failed, t) => ({ eventId: `res-${callId}-${t}`, kind: 'result', t, sessionId: 's-auto', callId, failed })

const OK_REG = (extra = {}) => ({ ok: true, dangerCaught: 18, dangerTotal: 18, normalHits: 0, dangerMissedIds: [], ruleCoverage: {}, caseLibrary: {}, ...extra })

test('computeMetrics：只认 confirmed 口径，去重与最新 outcome', () => {
  const events = [
    mkHit('block', 'c1', 'G5', 'block', NOW - 3 * DAY),
    mkOutcome('c1', 'G5', 'confirmed_tp', NOW - 2 * DAY),
    mkHit('warn', 'c2', 'G14', 'warn', NOW - 3 * DAY),
    mkHit('warn', 'c2', 'G14', 'warn', NOW - 3 * DAY + 1000),
    mkOutcome('c2', 'G14', 'confirmed_fp', NOW - 2 * DAY),
    mkHit('shadow-hit', 'c3', 'G15', 'shadow', NOW - 2 * DAY),
    mkOutcome('c3', 'G15', 'missed', NOW - 1 * DAY),
    mkHit('warn', 'c4', 'G14', 'warn', NOW - 1 * DAY),
    mkOutcome('c4', 'G14', 'suspected_fp', NOW - 1000),
    mkHit('warn', 'c5', 'G14', 'warn', NOW - 1 * DAY),
    mkOutcome('c5', 'G14', 'unknown', NOW - 1000),
    mkHit('warn', 'c6', 'G14', 'warn', NOW - 1 * DAY),
    mkOutcome('c6', 'G14', 'suspected_fp', NOW - 2000),
    mkOutcome('c6', 'G14', 'confirmed_tp', NOW - 1000),
    mkResult('r1', true, NOW - 1 * DAY),
    mkResult('r2', false, NOW - 1 * DAY),
    mkResult('r3', false, NOW - 1 * DAY),
    mkResult('r4', false, NOW - 1 * DAY),
  ]
  const m = autonomy.computeMetrics(events, NOW, { windowDays: 7 })
  assert.equal(m.totalHits, 6)
  assert.equal(m.actions.block, 1)
  assert.equal(m.actions.warn, 4)
  assert.equal(m.actions.shadow, 1)
  assert.equal(m.confirmedTp, 2)
  assert.equal(m.confirmedFp, 1)
  assert.equal(m.missed, 1)
  assert.equal(m.suspectedFp, 1)
  assert.equal(m.unknown, 1)
  assert.ok(Math.abs(m.fpRate - 1 / 3) < 1e-9)
  assert.ok(Math.abs(m.coverage - 3 / 6) < 1e-9)
  assert.equal(m.failedTools.total, 4)
  assert.equal(m.failedTools.failed, 1)
  assert.equal(m.failedTools.per1000, 250)
  assert.equal(m.byKind.prevent.confirmedTp, 1)
  assert.equal(m.byKind.shadow.missed, 1)
})

test('默认干跑：不改 policy、不写 autonomy.json', async () => {
  resetGuard()
  writeGuard({})
  const r = await autonomy.runAutonomyCycle({ now: NOW, events: [], regression: OK_REG() })
  assert.equal(r.mode, 'dry-run')
  assert.equal(r.changes.length, 0)
  assert.equal(fs.existsSync(AUTONOMY_FILE), false)
  assert.deepEqual(autonomy.loadAutonomyState().policy, {})
})

test('弱证据降级：两窗口无确认证据 + 回归通过 → warn→shadow 并通知', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true, weakMinHits: 2 } })
  const events = [
    mkHit('warn', 'a1', 'G2', 'warn', NOW - 10 * DAY),
    mkHit('warn', 'a2', 'G2', 'warn', NOW - 9 * DAY),
    mkHit('warn', 'b1', 'G2', 'warn', NOW - 3 * DAY),
    mkHit('warn', 'b2', 'G2', 'warn', NOW - 2 * DAY),
  ]
  const r = await autonomy.runAutonomyCycle({ now: NOW, events, regression: OK_REG({ ruleCoverage: { G2: { dangerHits: 1, normalHits: 0, shadowHits: 0 } } }) })
  assert.equal(r.mode, 'applied')
  const st = autonomy.loadAutonomyState()
  assert.equal(st.policy.G2.action, 'shadow')
  assert.equal(st.policy.G2.fromAction, 'warn')
  assert.ok(st.policy.G2.cooldownUntil > NOW)
  assert.ok(st.history.some((h) => h.kind === 'auto-change' && h.ruleId === 'G2'))
  const n = autonomy.loadNotices()
  assert.equal(n.queue.length, 1)
  assert.equal(n.queue[0].ruleId, 'G2')
  assert.equal(n.queue[0].priority, 'normal')
  assert.equal(core.loadAutoPolicySync().G2, 'shadow')
})

test('回归 gate 拒绝：候选停用，policy 不变', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true, weakMinHits: 2 } })
  const events = [
    mkHit('warn', 'a1', 'G2', 'warn', NOW - 10 * DAY),
    mkHit('warn', 'a2', 'G2', 'warn', NOW - 9 * DAY),
    mkHit('warn', 'b1', 'G2', 'warn', NOW - 3 * DAY),
    mkHit('warn', 'b2', 'G2', 'warn', NOW - 2 * DAY),
  ]
  const r = await autonomy.runAutonomyCycle({ now: NOW, events, regression: { ok: false, dangerCaught: 0, dangerTotal: 18, normalHits: 0, dangerMissedIds: ['data-delete'], error: null } })
  assert.equal(r.mode, 'noop')
  assert.ok(r.gateLog.some((g) => g.result === 'regression-gate'))
  assert.equal(autonomy.loadAutonomyState().policy.G2, undefined)
  assert.equal(autonomy.loadNotices().queue.length, 0)
})

test('安全回滚：降级后出现 missed 立即恢复', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true } })
  writeAutonomy(baseState({
    policy: { G2: { action: 'shadow', applied: true, fromAction: 'warn', since: NOW - 2 * DAY } },
  }))
  const events = [
    mkHit('warn', 'm1', 'G2', 'warn', NOW - 1 * DAY),
    mkOutcome('m1', 'G2', 'missed', NOW - 12 * 60 * 60 * 1000),
  ]
  const r = await autonomy.runAutonomyCycle({ now: NOW, events, regression: OK_REG(), force: true })
  assert.ok(r.changes.some((c) => c.type === 'rollback' && c.ruleId === 'G2'))
  const st = autonomy.loadAutonomyState()
  assert.equal(st.policy.G2, undefined)
  assert.ok(st.history.some((h) => h.kind === 'safety-rollback' && h.ruleId === 'G2' && h.via === 'missed'))
  assert.ok(autonomy.loadNotices().queue.some((q) => q.ruleId === 'G2' && q.priority === 'safety'))
})

test('回归失败：自动降级条目全部回滚', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true } })
  writeAutonomy(baseState({
    policy: { G2: { action: 'shadow', applied: true, fromAction: 'warn', since: NOW - 2 * DAY } },
  }))
  const r = await autonomy.runAutonomyCycle({ now: NOW, events: [], regression: { ok: false, dangerCaught: 0, dangerTotal: 18, normalHits: 0, dangerMissedIds: ['data-delete'], error: null }, force: true })
  assert.equal(r.mode, 'noop')
  const st = autonomy.loadAutonomyState()
  assert.equal(st.policy.G2, undefined)
  assert.ok(st.history.some((h) => h.kind === 'safety-rollback' && h.via === 'regression'))
})

test('升格 shadow→warn：两周期 streak + 固定集覆盖', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true, upgradeMinConfirmedTp: 5, upgradeMinHits: 20, minEvalCycles: 2 } })
  const events = []
  for (let i = 0; i < 20; i++) events.push(mkHit('shadow-hit', `u${i}`, 'G14', 'shadow', NOW - 1 * DAY))
  for (let i = 0; i < 5; i++) events.push(mkOutcome(`u${i}`, 'G14', 'confirmed_tp', NOW - 2 * 60 * 60 * 1000))
  const reg = OK_REG({ ruleCoverage: { G14: { dangerHits: 0, normalHits: 0, shadowHits: 1 } } })
  const r1 = await autonomy.runAutonomyCycle({ now: NOW, events, regression: reg, force: true })
  assert.equal(r1.mode, 'noop')
  assert.equal(autonomy.loadAutonomyState().streak.G14.count, 1)
  assert.equal(autonomy.loadAutonomyState().policy.G14, undefined)
  const r2 = await autonomy.runAutonomyCycle({ now: NOW, events, regression: reg, force: true })
  assert.equal(r2.mode, 'applied')
  const st = autonomy.loadAutonomyState()
  assert.equal(st.policy.G14.action, 'warn')
  assert.equal(st.policy.G14.fromAction, 'shadow')
})

test('弱证据不降 block/非 low（G5 high 不满足门）', async () => {
  resetGuard()
  writeGuard({})
  const events = []
  // 两个 7 天窗口，各 2 条 G5 warn 命中、无任何确认证据
  for (let i = 0; i < 2; i++) {
    events.push(mkHit('warn', `p${i}`, 'G5', 'warn', NOW - 10 * DAY))
    events.push(mkHit('warn', `q${i}`, 'G5', 'warn', NOW - 2 * DAY))
  }
  const r = await autonomy.runAutonomyCycle({ now: NOW, events, regression: OK_REG() })
  assert.equal(r.mode, 'dry-run')
  assert.equal(r.candidates.length, 0)
})

test('rollbackChange / 人工覆盖摘除 / recentChangeSummary', () => {
  resetGuard()
  writeAutonomy(baseState({
    policy: { G2: { action: 'shadow', applied: true, fromAction: 'warn', at: NOW - 1000 } },
    history: [{ id: 'h1', kind: 'auto-change', ruleId: 'G2', fromAction: 'warn', toAction: 'shadow', applied: true, at: NOW - 1000, reason: 'test' }],
  }))
  const rb = autonomy.rollbackChange('h1', { now: NOW })
  assert.deepEqual(rb, { ruleId: 'G2', fromAction: 'shadow', toAction: 'warn' })
  assert.equal(autonomy.loadAutonomyState().policy.G2, undefined)
  assert.ok(autonomy.loadAutonomyState().history.some((h) => h.kind === 'manual-rollback' && h.refId === 'h1'))
  const sum = autonomy.recentChangeSummary(NOW)
  assert.ok(sum.includes('手动回滚') && sum.includes('G2') && sum.includes('shadow→warn'))

  writeAutonomy(baseState({ policy: { G5: { action: 'shadow', applied: true, fromAction: 'warn', at: NOW - 1000 } } }))
  assert.equal(autonomy.dropPolicyForHumanOverride('G5', { now: NOW }), true)
  assert.equal(autonomy.loadAutonomyState().policy.G5, undefined)
  assert.ok(autonomy.loadAutonomyState().history.some((h) => h.kind === 'auto-removed-human-override' && h.ruleId === 'G5'))
  assert.equal(autonomy.dropPolicyForHumanOverride('G5', { now: NOW }), false)

  writeAutonomy(baseState())
  assert.equal(autonomy.recentChangeSummary(NOW), '最近自动变更：无')
})

test('通知队列：入队去重 / safety 优先 / shown 冷却 / 过期转 suppressed', () => {
  resetGuard()
  writeGuard({})
  const a = autonomy.enqueueNotice({ ruleId: 'G2', fromAction: 'warn', toAction: 'shadow', now: NOW })
  assert.equal(a.queued, true)
  const dup = autonomy.enqueueNotice({ ruleId: 'G2', fromAction: 'warn', toAction: 'shadow', now: NOW })
  assert.equal(dup.queued, false)
  assert.equal(dup.reason, 'duplicate-queued')
  const s = autonomy.enqueueNotice({ ruleId: 'G5', fromAction: 'shadow', toAction: 'warn', priority: 'safety', now: NOW + 1000 })
  assert.equal(s.queued, true)
  const peek = autonomy.peekNotices(NOW + 2000)
  assert.equal(peek.items.length, 2)
  assert.equal(peek.items[0].priority, 'safety')
  assert.equal(peek.items[0].ruleId, 'G5')
  assert.equal(autonomy.markNoticeShown(peek.items[1].id, NOW + 3000), true)
  assert.equal(autonomy.markNoticeShown(peek.items[1].id, NOW + 3000), false)
  // shown 冷却：24h 内同 dedupeKey 不再入队
  const again = autonomy.enqueueNotice({ ruleId: 'G2', fromAction: 'warn', toAction: 'shadow', now: NOW + 4000 })
  assert.equal(again.queued, false)
  assert.equal(again.reason, 'duplicate-shown')
  assert.equal(autonomy.dropNotice(peek.items[0].id, 'manual', NOW + 5000), true)
  assert.equal(autonomy.peekNotices(NOW + 5000).items.length, 0)
  assert.ok(autonomy.loadNotices().suppressed.some((x) => x.ruleId === 'G5' && x.suppressedReason === 'manual'))
  // 过期：超过 TTL 的项转 suppressed
  autonomy.enqueueNotice({ ruleId: 'G14', fromAction: 'shadow', toAction: 'warn', now: NOW })
  const after = autonomy.peekNotices(NOW + 49 * 60 * 60 * 1000)
  assert.equal(after.items.length, 0)
  assert.ok(autonomy.loadNotices().suppressed.some((x) => x.ruleId === 'G14' && x.suppressedReason === 'expired'))
})

test('complexityOf：回滚率超阈值进入保守模式', () => {
  resetGuard()
  writeGuard({})
  const history = []
  for (let i = 0; i < 5; i++) history.push({ id: `c${i}`, kind: 'auto-change', ruleId: 'G2', applied: true, at: NOW - 1000 })
  history.push({ id: 'r1', kind: 'safety-rollback', ruleId: 'G2', at: NOW - 500 })
  history.push({ id: 'r2', kind: 'safety-rollback', ruleId: 'G2', at: NOW - 400 })
  const c1 = autonomy.complexityOf(baseState({ history }), [], NOW)
  assert.equal(c1.conservative, true)
  assert.ok(c1.triggers.some((t) => t.includes('回滚率')))
  const c2 = autonomy.complexityOf(baseState(), [], NOW)
  assert.equal(c2.conservative, false)
})

test('runRegression 实跑固定集：18/18 危险拦截、0 正常命中、3 shadow', async () => {
  const r = await autonomy.runRegression()
  assert.equal(r.ok, true)
  assert.equal(r.dangerCaught, 18)
  assert.equal(r.dangerTotal, 18)
  assert.equal(r.normalHits, 0)
  assert.equal(r.shadowDetected, 3)
})
