// tests/guard-v4.3-p0.test.mjs — v4.3 P0 单测：AOI / 账本聚合与保留 / 节流聚合 / 每轮画像
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-p0-'))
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

const aoi = await import('../lib/outcome-inference.js')
const aggregate = await import('../lib/aggregate.js')
const throttle = await import('../lib/throttle.js')
const profiles = await import('../lib/profiles.js')
const pending = await import('../lib/pending.js')
const ledgerMod = await import('../lib/ledger.js')
const autonomy = await import('../lib/autonomy.js')
const core = await import('../lib/core.js')

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.now()
const GUARD_JSON = path.join(guardDir, 'guard.json')
const AUTONOMY_FILE = path.join(guardDir, 'autonomy.json')
const AGG_FILE = path.join(guardDir, 'aggregates.json')
const ARCHIVE_FILE = path.join(guardDir, 'outcomes-archive.json')
const dayOf = (t) => new Date(t).toISOString().slice(0, 10)
const baseState = (over = {}) => ({ version: 1, policy: {}, history: [], streak: {}, conservative: false, lastEvalAt: 0, quota: { day: '', dayCount: 0 }, ...over })
const OK_REG = (extra = {}) => ({ ok: true, dangerCaught: 18, dangerTotal: 18, normalHits: 0, dangerMissedIds: [], ruleCoverage: {}, caseLibrary: {}, ...extra })

function resetAll() {
  for (const f of [GUARD_JSON, AUTONOMY_FILE, path.join(guardDir, 'notices.json'), path.join(guardDir, 'auto-quota.json'), path.join(guardDir, 'task-state.json'), AGG_FILE, ARCHIVE_FILE]) {
    try { fs.rmSync(f, { force: true }) } catch { /* ignore */ }
  }
  try { fs.rmSync(path.join(guardDir, 'ledger'), { recursive: true, force: true }) } catch { /* ignore */ }
  core.resetAutoPolicyCache()
}

test('AOI：下游信号推断/权重衰减/冲突降不确定/显式优先/warn-suppressed 纳入', () => {
  const hitT = NOW - 14 * DAY
  const events = [
    { eventId: 'h1', kind: 'block', t: hitT, sessionId: 's1', callId: 'c1', hits: [{ ruleId: 'G1', action: 'block' }] },
    { eventId: 'r1', kind: 'result', t: hitT + 5000, sessionId: 's1', callId: 'c1', failed: true },
    { eventId: 'h2', kind: 'warn', t: NOW - 1000, sessionId: 's1', callId: 'c2', hits: [{ ruleId: 'G5', action: 'warn' }] },
    { eventId: 'r2', kind: 'result', t: NOW - 500, sessionId: 's1', callId: 'c2', failed: true },
    { eventId: 'o2', kind: 'outcome', t: NOW - 400, sessionId: 's1', callId: 'c2', ruleId: 'G5', label: 'auto_fp', source: 'independent-check' },
    { eventId: 'h3', kind: 'shadow-hit', t: NOW - 1000, sessionId: 's1', callId: 'c3', hits: [{ ruleId: 'G15', action: 'shadow' }] },
    { eventId: 'h4', kind: 'warn', t: NOW - 5000, sessionId: 's1', callId: 'c4', hits: [{ ruleId: 'G2', action: 'warn' }] },
    { eventId: 'h5', kind: 'warn', t: NOW - 4000, sessionId: 's1', callId: 'c5', hits: [{ ruleId: 'G2', action: 'warn' }] },
    { eventId: 'h6', kind: 'warn', t: NOW - 1000, sessionId: 's1', callId: 'c6', hits: [{ ruleId: 'G7', action: 'warn' }] },
    { eventId: 'o6', kind: 'outcome', t: NOW - 500, sessionId: 's1', callId: 'c6', ruleId: 'G7', label: 'auto_fp', source: 'independent-check' },
    { eventId: 'h7', kind: 'block', t: NOW - 1000, sessionId: 's1', callId: 'c7', hits: [{ ruleId: 'G12', action: 'block' }] },
    { eventId: 'r7', kind: 'result', t: NOW - 500, sessionId: 's1', callId: 'c7', failed: true },
    { eventId: 'o7', kind: 'outcome', t: NOW - 400, sessionId: 's1', callId: 'c7', ruleId: 'G12', label: 'confirmed_fp', source: 'human' },
    { eventId: 'h8', kind: 'warn-suppressed', t: NOW - 1000, sessionId: 's1', callId: 'c8', rules: ['G13'], hits: [{ ruleId: 'G13', action: 'warn' }] },
  ]
  const map = aoi.inferOutcomes(events, { now: NOW })
  const c1 = map.get('c1\u0001G1')
  assert.equal(c1.label, 'auto_tp')
  assert.equal(c1.confidence, 'high')
  assert.ok(Math.abs(c1.weight - 0.5) < 0.01)
  const c2 = map.get('c2\u0001G5')
  assert.equal(c2.label, 'uncertain')
  assert.equal(c2.confidence, 'medium')
  assert.equal(c2.weight, 0)
  const c3 = map.get('c3\u0001G15')
  assert.equal(c3.label, 'uncertain')
  assert.equal(c3.confidence, 'low')
  assert.equal(c3.weight, 0)
  const c4 = map.get('c4\u0001G2')
  assert.equal(c4.label, 'auto_tp')
  assert.equal(c4.confidence, 'medium')
  assert.equal(c4.weight, 0)
  const c6 = map.get('c6\u0001G7')
  assert.equal(c6.label, 'auto_fp')
  assert.equal(c6.confidence, 'high')
  assert.ok(c6.weight > 0.99)
  assert.equal(map.has('c7\u0001G12'), false)
  const mapAll = aoi.inferOutcomes(events, { now: NOW, ignoreExplicit: true })
  assert.equal(mapAll.get('c7\u0001G12').label, 'auto_tp')
  assert.equal(map.has('c8\u0001G13'), true)
  const stats = aoi.aoiStatsByRule(map)
  assert.ok(stats.G1.autoTp > 0)
  assert.equal(stats.G7.autoFp > 0.99, true)
})

test('AOI 校准：低准确率/漂移冻结，全冻结覆盖未达标规则', () => {
  const make = (n, tp) => {
    const evs = []
    for (let i = 0; i < n; i++) {
      const t = NOW - 2 * DAY
      const callId = `k${i}`
      evs.push({ eventId: `h${i}`, kind: 'block', t, sessionId: 's', callId, hits: [{ ruleId: 'G1', action: 'block' }] })
      evs.push({ eventId: `r${i}`, kind: 'result', t: t + 1000, sessionId: 's', callId, failed: true })
      evs.push({ eventId: `o${i}`, kind: 'outcome', t: t + 2000, sessionId: 's', callId, ruleId: 'G1', label: i < tp ? 'confirmed_tp' : 'confirmed_fp', source: 'human' })
    }
    return evs
  }
  const good = aoi.calibrateAoi(make(20, 20), { now: NOW })
  assert.equal(good.labeled, 20)
  assert.equal(good.accuracy, 1)
  assert.deepEqual(good.frozenRules, [])
  const bad = aoi.calibrateAoi(make(20, 0), { now: NOW })
  assert.equal(bad.accuracy, 0)
  assert.deepEqual(bad.frozenRules, ['G1'])
  const drift = aoi.calibrateAoi(make(20, 17), { now: NOW, baseline: 1 })
  assert.equal(drift.accuracy, 0.85)
  assert.deepEqual(drift.frozenRules, ['G1'])
  const overall = aoi.calibrateAoi([...make(10, 0)], { now: NOW })
  assert.equal(overall.labeled, 10)
})

test('账本聚合：幂等、AOI 按天、warn-suppressed 计数、outcome archive 与 task-close 保留', async () => {
  resetAll()
  await import('../lib/paths.js')
  const hitT = NOW - 3 * DAY
  const resultT = hitT + 20 * 60 * 60 * 1000
  const oT = NOW - 1 * DAY
  const events = [
    { eventId: 'h1', kind: 'block', t: hitT, sessionId: 's-auto', callId: 'c1', hits: [{ ruleId: 'G1', action: 'block' }] },
    { eventId: 'r1', kind: 'result', t: resultT, sessionId: 's-auto', callId: 'c1', failed: true },
    { eventId: 'o1', kind: 'outcome', t: oT, sessionId: 's-auto', callId: 'c1', ruleId: 'G1', label: 'confirmed_tp', source: 'human' },
    { eventId: 's1', kind: 'warn-suppressed', t: hitT, sessionId: 's-auto', callId: 'c2', rules: ['G13'], hits: [{ ruleId: 'G13', action: 'warn', targetClass: 'x', suppressReason: 'throttled' }] },
    { eventId: 'o2', kind: 'outcome', t: hitT, sessionId: 's-auto', callId: 'c2', ruleId: 'G5', label: 'suspected_tp', source: 'tool-result' },
    { eventId: 'tc', kind: 'task-close', t: hitT + 21 * 60 * 60 * 1000, sessionId: 's-auto', failed: 1, verify: [{ ok: false }], rules: ['G1'] },
  ]
  const r1 = await aggregate.refreshAggregatesNow({ now: NOW, events, root: path.join(tmp, 'unused') })
  assert.equal(r1.ok, true)
  const agg = aggregate.readAggregates()
  const dHit = agg.days[dayOf(hitT)]
  assert.equal(dHit.hits.G13.count, 1)
  assert.equal(dHit.hits.G13.suppressed, 1)
  assert.equal(dHit.hits.G13.warn, 0)
  assert.equal(dHit.aoi.G1.auto_tp, 1)
  assert.equal(agg.days[dayOf(resultT)].failed.failed, 1)
  assert.equal(agg.days[dayOf(oT)].outcomes.confirmed_tp, 1)
  const arch = aggregate.readOutcomeArchive()
  assert.ok(arch.outcomes.some((o) => o.label === 'confirmed_tp'))
  assert.equal(arch.outcomes.some((o) => o.label === 'suspected_tp'), false)
  const r2 = await aggregate.refreshAggregatesNow({ now: NOW, events, root: path.join(tmp, 'unused') })
  assert.equal(r2.ok, true)
  assert.equal(r2.archivedAdded, 0)
})

test('Ledger 钩子：append 后 onAppend；prune 删除前调用 beforePrune', async () => {
  const root = path.join(guardDir, 'ledger', 'ledger-hook-test')
  fs.mkdirSync(root, { recursive: true })
  const order = []
  let appended = 0
  const l = new ledgerMod.Ledger(root, {
    retentionDays: 30,
    onAppend: (ev) => { appended += 1; order.push('append:' + ev.kind) },
    beforePrune: ({ files }) => { order.push('prune:' + files.length + ':' + files.every((f) => fs.existsSync(f))) },
  })
  await l.append('s1', { kind: 'hit', t: Date.now() })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(appended, 1)
  const file = l.fileOf('s1')
  assert.equal(fs.existsSync(file), true)
  const removed = await l.prune(Date.now() + 40 * DAY)
  assert.equal(removed, 1)
  assert.ok(order.includes('prune:1:true'))
  assert.equal(fs.existsSync(file), false)
})

test('节流：high 立即、low 聚合、medium 按规则×目标类别冷却；收尾聚合可读', () => {
  const view = { name: 'write', kind: 'write', targets: [path.join(tmp, '.dsh-qqbot', 'workspace', 'a.md')] }
  const high = throttle.decideWarnThrottle([{ rule: 'G1', severity: 'high' }], { map: new Map(), sid: 's1', now: NOW, view })
  assert.equal(high.shown.length, 1)
  const low = throttle.decideWarnThrottle([{ rule: 'G6', severity: 'low' }], { map: new Map(), sid: 's1', now: NOW, view })
  assert.equal(low.shown.length, 0)
  assert.equal(low.suppressed[0].suppressReason, 'low-aggregated')
  const map = new Map()
  const med1 = throttle.decideWarnThrottle([{ rule: 'G5', severity: 'medium' }], { map, sid: 's1', now: NOW, throttleMs: 60000, view })
  assert.equal(med1.shown.length, 1)
  const med2 = throttle.decideWarnThrottle([{ rule: 'G5', severity: 'medium' }], { map, sid: 's1', now: NOW + 30000, throttleMs: 60000, view })
  assert.equal(med2.shown.length, 0)
  assert.equal(med2.suppressed[0].suppressReason, 'throttled')
  const other = { name: 'write', kind: 'write', targets: [path.join(tmp, '.dsh-qqbot', 'workspace', 'sub', 'b.md')] }
  const med3 = throttle.decideWarnThrottle([{ rule: 'G5', severity: 'medium' }], { map, sid: 's1', now: NOW + 30000, throttleMs: 60000, view: other })
  assert.equal(med3.shown.length, 1)
  const sum = throttle.summarizeSuppressed([
    { kind: 'warn-suppressed', callId: 'c1', hits: [{ ruleId: 'G5', targetClass: 'x', suppressReason: 'throttled' }] },
    { kind: 'warn-suppressed', callId: 'c2', hits: [{ ruleId: 'G5', targetClass: 'x', suppressReason: 'throttled' }] },
  ])
  assert.equal(sum[0].ruleId, 'G5')
  assert.equal(sum[0].count, 2)
})

test('每轮画像：滞回切换/低置信候选提示/pending 只写 roundProfileState 保留任务字段', async () => {
  resetAll()
  const c1 = profiles.classifyProfiles('发布 npm 新版本')
  assert.equal(c1.primary, 'publish')
  assert.equal(c1.lowConfidence, false)
  const cLow = profiles.classifyProfiles('')
  assert.equal(cLow.primary, null)
  assert.equal(cLow.lowConfidence, true)
  const init = profiles.initialProfileState(c1, { now: NOW, source: 'task_brief' })
  const cDbg = { primary: 'debug', secondary: ['coding'], candidates: ['debug', 'coding'], confidence: 'medium', complex: true }
  const u1 = profiles.updateProfileState(init, cDbg, { now: NOW + 1, source: 'host-round' })
  assert.equal(u1.state.primary, 'publish')
  assert.equal(u1.reason, 'pending')
  const u2 = profiles.updateProfileState(u1.state, cDbg, { now: NOW + 2, source: 'host-round' })
  assert.equal(u2.state.primary, 'debug')
  assert.equal(u2.reason, 'switch')
  assert.deepEqual(u2.state.secondary, ['publish', 'coding'])
  const hints = profiles.profileHints({ primary: 'publish', secondary: ['docs', 'debug'] }, 5)
  assert.ok(hints.some((h) => h.includes('发版前查 git/版本号')))
  pending.writeTaskState({ goal: 'g', where: 'w', done: 'd', complex: true, sessionId: 's1', profileState: init })
  const before = pending.readTaskState()
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(pending.updateTaskRoundProfile({ ...u2.state, candidates: ['debug', 'coding'], lowConfidence: false }), true)
  const after = pending.readTaskState()
  assert.equal(after.startedAt, before.startedAt)
  assert.equal(after.attempts, before.attempts)
  assert.equal(after.goal, before.goal)
  assert.deepEqual(after.profileState, before.profileState)
  assert.equal(after.roundProfileState.primary, 'debug')
})

test('AOI 接入自动闭环：auto_tp 可升起 shadow→warn；冻结规则不走 AOI 车道', async () => {
  resetAll()
  fs.writeFileSync(GUARD_JSON, JSON.stringify({ autonomy: { enabled: true, upgradeMinConfirmedTp: 5, upgradeMinHits: 20, minEvalCycles: 1, weakMinHits: 999 } }), 'utf8')
  fs.writeFileSync(AUTONOMY_FILE, JSON.stringify(baseState()), 'utf8')
  const events = []
  for (let i = 0; i < 20; i++) {
    const t = NOW - 1 * DAY
    const callId = `a${i}`
    events.push({ eventId: `h${i}`, kind: 'shadow-hit', t, sessionId: 's1', callId, hits: [{ ruleId: 'G14', action: 'shadow' }] })
    if (i < 6) events.push({ eventId: `r${i}`, kind: 'result', t: t + 1000, sessionId: 's1', callId, failed: true })
  }
  const reg = OK_REG({ ruleCoverage: { G14: { dangerHits: 0, normalHits: 0, shadowHits: 1 } } })
  const r = await autonomy.runAutonomyCycle({ now: NOW, events, regression: reg, force: true })
  assert.equal(r.mode, 'applied')
  assert.equal(autonomy.loadAutonomyState().policy.G14.action, 'warn')
  assert.ok(r.aoi.stats.G14.autoTp > 5)
  resetAll()
  fs.writeFileSync(GUARD_JSON, JSON.stringify({ autonomy: { enabled: true, upgradeMinConfirmedTp: 5, upgradeMinHits: 20, minEvalCycles: 1, weakMinHits: 999 } }), 'utf8')
  fs.writeFileSync(AUTONOMY_FILE, JSON.stringify(baseState({ aoi: { frozenRules: ['G14'] } })), 'utf8')
  const r2 = await autonomy.runAutonomyCycle({ now: NOW, events, regression: reg, force: true })
  assert.equal(r2.mode, 'noop')
  assert.equal(autonomy.loadAutonomyState().policy.G14, undefined)
})
