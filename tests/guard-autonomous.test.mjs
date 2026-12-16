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
const l4 = await import('../lib/l4.js')
const exemptions = await import('../lib/exemptions.js')
const taskguard = await import('../lib/taskguard.js')
const mistakesMod = await import('../lib/mistakes.js')
const ledgerMod = await import('../lib/ledger.js')
const replay = await import('../lib/replay.js')

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.now()
const GUARD_JSON = path.join(guardDir, 'guard.json')
const AUTONOMY_FILE = path.join(guardDir, 'autonomy.json')
const NOTICES_FILE = path.join(guardDir, 'notices.json')

function resetGuard() {
  for (const f of [GUARD_JSON, AUTONOMY_FILE, NOTICES_FILE, path.join(guardDir, 'auto-quota.json'), path.join(guardDir, 'rules.json'), path.join(guardDir, 'rules-l4.json'), path.join(guardDir, 'rules.l4.json'), path.join(guardDir, 'exemptions.json'), path.join(guardDir, 'mistakes.json'), path.join(guardDir, 'checks-ingested.json'), path.join(guardDir, 'task-state.json'), path.join(guardDir, 'pending-check.json')]) {
    try { fs.rmSync(f, { force: true }) } catch { /* ignore */ }
  }
  for (const d of [path.join(guardDir, 'checks'), path.join(guardDir, 'ledger')]) {
    try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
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
  writeGuard({ autonomy: { enabled: true, evalIntervalMs: 1 } })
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

const L4_FILE = path.join(guardDir, 'rules.l4.json')
const writeL4 = (drafts) => fs.writeFileSync(L4_FILE, JSON.stringify({ version: 1, drafts }, null, 2), 'utf8')
const ruleDraft = (over = {}) => ({
  id: 'l4-rule1', title: '以后改护栏代码前必须先跑 snapshot.mjs 备份', evidence: '每次改完先跑 snapshot.mjs',
  pattern: 'snapshot\\.mjs', patternCandidate: 'snapshot\\.mjs',
  patternValidation: { passed: true, negativeHits: 0, boundaryHits: 0, positives: 5, sampleCount: 5, negativesChecked: 17, boundariesChecked: 8, reason: 'ok' },
  destination: 'rule', semanticKey: 'l4:snapshot-backup', experienceId: 'l4-rule1', action: 'warn', state: 'draft',
  createdAt: new Date(NOW - 2 * DAY).toISOString(), hits: 0, falsePositives: 0, confirmedTp: 0, shadowHits: 0, confirmedFp: 0, missed: 0,
  provenance: { confirmed: false, contextSamples: ['改护栏前先跑 snapshot.mjs 备份'] },
  supportSessions: ['s1', 's2', 's3'], supportCount: 3, ...over,
})
const mkL4Hit = (kind, callId, ruleId, t) => ({ eventId: `l4-${callId}-${ruleId}-${t}`, kind, t, sessionId: 's-auto', callId, rules: [ruleId] })

test('L4 自动分类：pattern 校验 / 去重 / checklist / confirmed 才写错题', async () => {
  resetGuard()
  const r1 = await l4.addDraft({ title: '以后改护栏代码前必须先跑 snapshot.mjs 备份', evidence: '每次改完先跑 snapshot.mjs', sessionId: 's-a', destination: 'rule', contextSamples: ['改护栏前先跑 snapshot.mjs 备份'] })
  assert.equal(r1.duplicate, false)
  assert.equal(r1.draft.destination, 'rule')
  assert.equal(r1.draft.patternValidation && r1.draft.patternValidation.passed, true)
  const r2 = await l4.addDraft({ title: '以后改护栏代码前必须先跑 snapshot.mjs 备份', evidence: '同样教训', sessionId: 's-b', destination: 'rule', contextSamples: ['改护栏前先跑 snapshot.mjs 备份'] })
  assert.equal(r2.duplicate, true)
  assert.ok(r2.draft.supportSessions.includes('s-a') && r2.draft.supportSessions.includes('s-b'))
  assert.equal(r2.draft.supportCount, 2)
  const c1 = await l4.addDraft({ title: '收尾前核对交付物是否齐全并确认无残留临时文件', evidence: '', sessionId: 's-c' })
  assert.equal(c1.draft.destination, 'checklist')
  // task_close 的 improve 候选不显式指 rule 时也要自动分类：含可校验 pattern → rule
  const cand = l4.extractDraftCandidate('以后 scripts/run.ps1 脚本一律写成 UTF-8 无 BOM')
  assert.ok(cand && cand.pattern === '')
  const auto = await l4.addDraft({ ...cand, sessionId: 's-auto', contextSamples: ['以后 scripts/run.ps1 脚本一律写成 UTF-8 无 BOM'] })
  assert.equal(auto.draft.destination, 'rule')
  assert.equal(auto.draft.patternValidation && auto.draft.patternValidation.passed, true)
  const m1 = await l4.addDraft({ title: '错题：改配置前忘检查服务状态', evidence: '配置未核对', destination: 'mistake', provenance: { confirmed: false }, sessionId: 's-d' })
  assert.equal(m1.draft.destination, 'checklist')
  const m2 = await l4.addDraft({ title: '错题：重启前忘备份导致无法回退', evidence: '快照缺失', destination: 'mistake', provenance: { confirmed: true, contextSamples: ['重启前没备份'] }, sessionId: 's-e' })
  assert.equal(m2.draft.destination, 'mistake')
  assert.equal(m2.draft.state, 'active')
  const mk = await mistakesMod.loadMistakes()
  assert.ok(mk.records.some((m) => String(m.evidence || '').includes('快照缺失')))
})

test('L4 默认干跑 + 开启后 draft→shadow + 回归 gate 拦截', async () => {
  resetGuard()
  writeGuard({})
  writeL4([ruleDraft()])
  const before = fs.readFileSync(L4_FILE, 'utf8')
  await l4.autoPromote(NOW, { events: [], regression: OK_REG() })
  assert.equal(fs.readFileSync(L4_FILE, 'utf8'), before)
  const evs = await ledgerMod.readLedgerAll(7, { now: NOW })
  assert.ok(evs.some((e) => e.kind === 'auto-decision' && e.ruleId === 'l4-rule1' && e.dryRun === true))
  writeGuard({ autonomy: { enabled: true, evalIntervalMs: 1 } })
  await l4.autoPromote(NOW, { events: [], regression: { ok: false, error: 'fail' } })
  assert.equal(JSON.parse(fs.readFileSync(L4_FILE, 'utf8')).drafts[0].state, 'draft')
  await l4.autoPromote(NOW + 1000, { events: [], regression: OK_REG() })
  const db = JSON.parse(fs.readFileSync(L4_FILE, 'utf8'))
  assert.equal(db.drafts[0].state, 'shadow')
  const evs2 = await ledgerMod.readLedgerAll(7, { now: NOW })
  assert.ok(evs2.some((e) => e.kind === 'auto-decision' && e.ruleId === 'l4-rule1' && e.applied === true && e.type === 'upgrade'))
})

test('L4 检查项：累计 5 个会话自动启用并进入检查项池', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true } })
  for (let i = 0; i < 5; i++) {
    await l4.addDraft({ title: '收尾前核对交付物是否齐全并确认无残留临时文件', evidence: '', sessionId: 'cs-' + i })
  }
  const before = JSON.parse(fs.readFileSync(L4_FILE, 'utf8')).drafts[0]
  assert.equal(before.destination, 'checklist')
  assert.equal(before.state, 'draft')
  await l4.autoPromote(NOW, { events: [], regression: OK_REG() })
  const db = JSON.parse(fs.readFileSync(L4_FILE, 'utf8'))
  assert.equal(db.drafts[0].state, 'active')
  assert.equal(db.drafts[0].action, 'checklist')
  const items = l4.activeChecklistItems(4)
  assert.ok(items.some((x) => x.id === db.drafts[0].id))
})

test('L4 文案：主流程不再提示人工确认', () => {
  const src = fs.readFileSync(new URL('../lib/taskguard.js', import.meta.url), 'utf8')
  assert.ok(!/待人工确认|不自动转正/.test(src))
})

test('L4 shadow→warn：需连续两个评估周期达标', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true, upgradeMinConfirmedTp: 2, upgradeMinHits: 2, minEvalCycles: 2, evalIntervalMs: 1 } })
  writeL4([ruleDraft({
    state: 'shadow', shadowSince: new Date(NOW - DAY).toISOString(),
    caseLibrary: { positive: 5, negative: 10, boundary: 5 },
  })])
  const events = [
    mkL4Hit('shadow-hit', 'x1', 'l4-rule1', NOW - DAY),
    mkL4Hit('shadow-hit', 'x2', 'l4-rule1', NOW - DAY + 1000),
    mkOutcome('x1', 'l4-rule1', 'confirmed_tp', NOW - 500),
    mkOutcome('x2', 'l4-rule1', 'confirmed_tp', NOW - 400),
  ]
  await l4.autoPromote(NOW, { events, regression: OK_REG() })
  assert.equal(JSON.parse(fs.readFileSync(L4_FILE, 'utf8')).drafts[0].state, 'shadow')
  await l4.autoPromote(NOW + 1000, { events, regression: OK_REG() })
  const db = JSON.parse(fs.readFileSync(L4_FILE, 'utf8'))
  assert.equal(db.drafts[0].state, 'active')
  assert.equal(db.drafts[0].action, 'warn')
  const evs = await ledgerMod.readLedgerAll(7, { now: NOW + 2000 })
  assert.ok(evs.some((e) => e.kind === 'auto-decision' && e.ruleId === 'l4-rule1' && e.applied === true && e.type === 'upgrade' && e.toAction === 'active'))
})

test('L4 shadow→warn：无用例库门槛时保持 shadow', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true, upgradeMinConfirmedTp: 2, upgradeMinHits: 2, minEvalCycles: 2, evalIntervalMs: 1 } })
  writeL4([ruleDraft({
    state: 'shadow', shadowSince: new Date(NOW - DAY).toISOString(),
    patternValidation: { passed: true, negativeHits: 0, boundaryHits: 0, positives: 1, sampleCount: 1, negativesChecked: 17, boundariesChecked: 8, reason: 'ok' },
  })])
  const events = [
    mkL4Hit('shadow-hit', 'x1', 'l4-rule1', NOW - DAY),
    mkL4Hit('shadow-hit', 'x2', 'l4-rule1', NOW - DAY + 1000),
    mkOutcome('x1', 'l4-rule1', 'confirmed_tp', NOW - 500),
    mkOutcome('x2', 'l4-rule1', 'confirmed_tp', NOW - 400),
  ]
  await l4.autoPromote(NOW, { events, regression: OK_REG() })
  await l4.autoPromote(NOW + 1000, { events, regression: OK_REG() })
  const db = JSON.parse(fs.readFileSync(L4_FILE, 'utf8'))
  assert.equal(db.drafts[0].state, 'shadow')
})

test('core L4：shadow 只记账不拦截；active warn 命中提示', async () => {
  resetGuard()
  writeGuard({ enabled: true, rulesMode: 'v9' })
  const ws = path.join(tmp, '.dsh-qqbot', 'workspace')
  const file = path.join(ws, 'l4-eval-test.txt')
  const ex = { name: 'pwsh', arguments: { command: 'node snapshot.mjs' }, agent: { session: { id: 'sid-l4' } } }
  const writeEx = { name: 'write', arguments: { file_path: file, content: 'snapshot.mjs' }, agent: { session: { id: 'sid-l4' } } }
  writeL4([ruleDraft({ state: 'shadow' })])
  core.resetAutoPolicyCache()
  const st = { fileMtimes: new Map(), writtenFiles: new Set(), workspace: ws }
  const rShadow = core.evaluate(ex, st)
  assert.equal(rShadow.decision, 'allow')
  assert.ok(rShadow.shadowHits.some((h) => h.rule === 'l4-rule1'))
  writeL4([ruleDraft({ state: 'active', action: 'warn' })])
  core.resetAutoPolicyCache()
  const rWarn = core.evaluate(ex, st)
  assert.equal(rWarn.decision, 'warn')
  assert.ok(rWarn.hits.some((h) => h.rule === 'l4-rule1' && h.action === 'warn'))
  const rWrite = core.evaluate(writeEx, st)
  assert.ok(!rWrite.hits.some((h) => h.rule === 'l4-rule1'))
  assert.ok(!rWrite.shadowHits.some((h) => h.rule === 'l4-rule1'))

  writeL4([ruleDraft({ id: 'l4-publish-test', title: '发版检查', pattern: 'npm\\s+publish', state: 'active', action: 'warn' })])
  core.resetAutoPolicyCache()
  const rWritePub = core.evaluate({ name: 'write', arguments: { file_path: file, content: 'npm publish' }, agent: { session: { id: 'sid-l4' } } }, st)
  assert.ok(!rWritePub.hits.some((h) => h.rule === 'l4-publish-test'))
  const rEchoPub = core.evaluate({ name: 'pwsh', arguments: { command: 'Write-Output "npm publish"' }, agent: { session: { id: 'sid-l4' } } }, st)
  assert.ok(!rEchoPub.hits.some((h) => h.rule === 'l4-publish-test'))
  const rRealPub = core.evaluate({ name: 'pwsh', arguments: { command: 'npm publish' }, agent: { session: { id: 'sid-l4' } } }, st)
  assert.ok(rRealPub.hits.some((h) => h.rule === 'l4-publish-test'))

  writeL4([ruleDraft({ id: 'l4-publish-precheck', title: '发版检查', pattern: 'npm\\s+publish|git\\s+tag\\s+v\\d', state: 'active', action: 'warn' })])
  core.resetAutoPolicyCache()
  const rPrecheckEcho = core.evaluate({ name: 'pwsh', arguments: { command: 'echo npm publish' }, agent: { session: { id: 'sid-l4' } } }, st)
  assert.ok(!rPrecheckEcho.hits.some((h) => h.rule === 'l4-publish-precheck'))
  const rPrecheckWrite = core.evaluate({ name: 'write', arguments: { file_path: file, content: 'npm publish' }, agent: { session: { id: 'sid-l4' } } }, st)
  assert.ok(!rPrecheckWrite.hits.some((h) => h.rule === 'l4-publish-precheck'))
  const rPrecheckReal = core.evaluate({ name: 'pwsh', arguments: { command: 'npm publish' }, agent: { session: { id: 'sid-l4' } } }, st)
  assert.ok(rPrecheckReal.hits.some((h) => h.rule === 'l4-publish-precheck'))
  const rPrecheckTag = core.evaluate({ name: 'pwsh', arguments: { command: 'git tag v1.2.3' }, agent: { session: { id: 'sid-l4' } } }, st)
  assert.ok(rPrecheckTag.hits.some((h) => h.rule === 'l4-publish-precheck'))
})

test('exemptions：自动冷却决策 / 会话隔离 / 只取消 auto 豁免', async () => {
  resetGuard()
  const now = Date.now()
  assert.equal(exemptions.autoCoolDecision({ hitTimes: [], now }).ok, false)
  assert.equal(exemptions.autoCoolDecision({ hitTimes: [now - 2000, now - 1000, now], now, lastFailureAt: now - 60_000 }).ok, false)
  const d = exemptions.autoCoolDecision({ hitTimes: [now - 2000, now - 1000, now], now })
  assert.equal(d.ok, true)
  assert.equal(d.hits, 3)
  assert.throws(() => exemptions.createExemption({ ruleId: 'G14', sessionId: '*', by: 'auto', now, reason: 'x' }))
  exemptions.createExemption({ ruleId: 'G14', sessionId: 's1', by: 'auto', now, reason: 'x' })
  assert.equal(exemptions.isExempted('G14', 's1', now + 10), true)
  assert.equal(exemptions.isExempted('G14', 's2', now + 10), false)
  assert.equal(exemptions.cancelAutoExemptions({ sessionId: 's1', ruleIds: ['G14'], reason: 'tool-failure' }).length, 1)
  assert.equal(exemptions.isExempted('G14', 's1', now + 10), false)
  exemptions.createExemption({ ruleId: 'G14', sessionId: 's1', by: 'human', now, reason: 'human' })
  assert.equal(exemptions.cancelAutoExemptions({ sessionId: 's1', ruleIds: ['G14'], reason: 'x' }).length, 0)
  assert.equal(exemptions.isExempted('G14', 's1', now + 10), true)
})

test('独立检查结果回流：outcome 归因 + 无规则问题转草稿 + 幂等', async () => {
  resetGuard()
  const checksDir = path.join(guardDir, 'checks')
  fs.mkdirSync(checksDir, { recursive: true })
  fs.writeFileSync(path.join(checksDir, 'c1.json'), JSON.stringify({
    ok: false,
    points: ['检查 G14 误报'],
    findings: [
      { ruleId: 'G14', label: 'confirmed_fp', text: 'G14 误报' },
      { text: '漏报 G5：写入敏感路径没拦' },
      { text: '收尾前要核对交付物路径并确认无残留临时文件' },
    ],
  }), 'utf8')
  const state = { ledger: { append: async (sessionId, ev) => { state.events.push({ ...ev, sessionId }) } }, autoCorrectionAt: new Map([['s1:G14', 0]]), events: [] }
  const events = []
  const r = await taskguard.ingestChecks(state, (e) => events.push(e))
  assert.equal(r.ingested, 1)
  assert.equal(r.outcomes, 2)
  assert.ok(r.drafts >= 1)
  const outcomes = state.events.filter((e) => e.kind === 'outcome')
  assert.ok(outcomes.some((e) => e.ruleId === 'G14' && e.label === 'suspected_fp' && e.phase === 'check'))
  assert.ok(outcomes.some((e) => e.ruleId === 'G5' && e.label === 'suspected_tp'))
  assert.equal(state.autoCorrectionAt.get('s1:G14'), 0)
  const db = JSON.parse(fs.readFileSync(L4_FILE, 'utf8'))
  assert.ok(db.drafts.some((d) => String(d.title).includes('收尾前要核对交付物路径')))
  const before = state.events.length
  const r2 = await taskguard.ingestChecks(state, () => {})
  assert.equal(r2.ingested, 0)
  assert.equal(state.events.length, before)
})

test('callId 覆盖率：同一 callId 多规则只算一个分母', () => {
  const s = autonomy.summarizeEntries([
    { callId: 'c1', ruleId: 'G2', action: 'warn', label: 'confirmed_tp' },
    { callId: 'c1', ruleId: 'G5', action: 'warn', label: 'unknown' },
    { callId: 'c2', ruleId: 'G2', action: 'warn', label: 'unknown' },
  ])
  assert.equal(s.hits, 3)
  assert.equal(s.uniqueCalls, 2)
  assert.equal(s.confirmedCalls, 1)
  assert.equal(s.coverage, 0.5)
})

test('computeMetrics：byProfile / 提醒防错分列 / 上一窗口趋势', () => {
  resetGuard()
  const events = [
    { ...mkHit('block', 'p1', 'G5', 'block', NOW - DAY), taskProfile: 'coding' },
    mkOutcome('p1', 'G5', 'confirmed_tp', NOW - DAY + 1000),
    { ...mkHit('warn', 'p2', 'G4', 'warn', NOW - DAY), taskProfile: 'coding' },
    { ...mkHit('warn', 'old1', 'G4', 'warn', NOW - 10 * DAY), taskProfile: 'novel' },
  ]
  const m = autonomy.computeMetrics(events, NOW, { windowDays: 7 })
  assert.equal(m.byProfile.coding.hits, 2)
  assert.equal(m.byKind.prevent.hits, 1)
  assert.equal(m.byKind.remind.hits, 1)
  assert.equal(m.previous.totalHits, 1)
  assert.equal(m.previous.byProfile.novel.hits, 1)
})

test('历史回放：元数据类可回放并去重，模式类不可回放', () => {
  assert.equal(replay.replayClassOf('G5').replayable, false)
  assert.equal(replay.replayClassOf('G8').replayable, false)
  assert.equal(replay.replayClassOf('G15').replayable, false)
  assert.equal(replay.replayClassOf('G17').replayable, false)
  assert.equal(replay.replayClassOf('G1').replayable, false)
  assert.equal(replay.replayClassOf('l4-rule1', { pattern: 'x' }).replayable, false)
  const fs0 = replay.buildFeatureSummary({ kind: 'command', name: 'pwsh', targets: ['a.txt'], command: 'rm -rf a.txt' })
  assert.deepEqual(fs0, { kind: 'command', tool: 'pwsh', targets: ['a.txt'] })
  const rep = replay.replayRule('G5', { events: [], now: NOW })
  assert.equal(rep.applicable, false)
  assert.equal(rep.ok, false)
})

test('升格 shadow→warn：模式类规则没有历史回放兜底，无用例库不得升格', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true, upgradeMinConfirmedTp: 5, upgradeMinHits: 20, minEvalCycles: 2 } })
  writeAutonomy(baseState({ policy: { G15: { action: 'shadow', applied: true, fromAction: 'shadow', since: NOW - 3 * DAY } } }))
  const events = []
  for (let i = 0; i < 20; i++) {
    events.push({ ...mkHit('shadow-hit', 'rr' + i, 'G15', 'shadow', NOW - DAY), featureSummary: { kind: 'write', outsideWriteCount: 1 } })
  }
  for (let i = 0; i < 5; i++) events.push(mkOutcome('rr' + i, 'G15', 'confirmed_tp', NOW - 1000))
  const r1 = await autonomy.runAutonomyCycle({ now: NOW, events, regression: OK_REG(), force: true })
  assert.equal(r1.mode, 'noop')
  const r2 = await autonomy.runAutonomyCycle({ now: NOW, events, regression: OK_REG(), force: true })
  assert.equal(r2.mode, 'noop')
  assert.equal(autonomy.loadAutonomyState().policy.G15.action, 'shadow')
})

test('block→warn 降级默认关闭，开启 autoBlockDemote 后才生效', async () => {
  resetGuard()
  const events = []
  for (const win of [10, 2]) {
    for (let i = 0; i < 3; i++) {
      const t = NOW - win * DAY + i * 1000
      events.push(mkHit('warn', `b${win}-${i}`, 'G5', 'warn', t))
      events.push(mkOutcome(`b${win}-${i}`, 'G5', 'confirmed_fp', t + 500))
    }
  }
  writeGuard({ autonomy: { enabled: true } })
  writeAutonomy(baseState({ policy: { G5: { action: 'block', applied: true, fromAction: 'warn', since: NOW - 5 * DAY } } }))
  const r0 = await autonomy.runAutonomyCycle({ now: NOW, events, regression: OK_REG(), force: true })
  assert.equal(r0.mode, 'noop')
  assert.equal(autonomy.loadAutonomyState().policy.G5.action, 'block')
  resetGuard()
  writeGuard({ autonomy: { enabled: true, autoBlockDemote: true } })
  writeAutonomy(baseState({ policy: { G5: { action: 'block', applied: true, fromAction: 'warn', since: NOW - 5 * DAY } } }))
  const r1 = await autonomy.runAutonomyCycle({ now: NOW, events, regression: OK_REG(), force: true })
  assert.equal(r1.mode, 'applied')
  assert.equal(autonomy.loadAutonomyState().policy.G5.action, 'warn')
})

test('task_brief/close 变更摘要消费通知队列（安全优先、同队列去重）', () => {
  resetGuard()
  writeGuard({})
  autonomy.enqueueNotice({ ruleId: 'G2', fromAction: 'warn', toAction: 'shadow', now: NOW })
  autonomy.enqueueNotice({ ruleId: 'G5', fromAction: 'shadow', toAction: 'warn', priority: 'safety', now: NOW + 1 })
  const s = autonomy.consumeChangeSummary(NOW + 2)
  assert.ok(s.includes('G5'))
  assert.ok(!autonomy.peekNotices(NOW + 3).items.some((x) => x.ruleId === 'G5'))
  assert.equal(autonomy.consumeChangeSummary(NOW + 4).includes('G2'), true)
})

test('L4 评估周期门：同一周期内重启不重复累计', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true } })
  writeL4([ruleDraft()])
  await l4.autoPromote(NOW, { events: [], regression: OK_REG() })
  assert.equal(JSON.parse(fs.readFileSync(L4_FILE, 'utf8')).drafts[0].state, 'shadow')
  assert.equal(autonomy.loadAutonomyState().lastL4EvalAt, NOW)
  await l4.autoPromote(NOW + 1000, { events: [], regression: OK_REG() })
  assert.equal(autonomy.loadAutonomyState().lastL4EvalAt, NOW)
})

const checklistDraft = (over = {}) => ({
  id: 'l4-check1', title: '收尾前核对交付物是否齐全并确认无残留临时文件', evidence: '',
  pattern: '', patternCandidate: '', destination: 'checklist', semanticKey: 'l4:check1', experienceId: 'l4-check1',
  action: 'checklist', state: 'draft', createdAt: new Date(NOW - 2 * DAY).toISOString(),
  hits: 0, falsePositives: 0, confirmedTp: 0, shadowHits: 0, confirmedFp: 0, missed: 0,
  provenance: { confirmed: false }, supportSessions: ['s1', 's2', 's3', 's4', 's5'], supportCount: 5, ...over,
})

test('L4 每周期最多 1 条：规则与检查项合计', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true, evalIntervalMs: 1 } })
  writeL4([ruleDraft(), checklistDraft()])
  await l4.autoPromote(NOW, { events: [], regression: OK_REG() })
  const db = JSON.parse(fs.readFileSync(L4_FILE, 'utf8'))
  const rule = db.drafts.find((d) => d.id === 'l4-rule1')
  const check = db.drafts.find((d) => d.id === 'l4-check1')
  assert.equal(rule.state, 'shadow')
  assert.equal(check.state, 'draft')
})

test('L4 保守模式：自动启用检查项也被拦截', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true, evalIntervalMs: 1 } })
  writeAutonomy(baseState({ conservative: true }))
  writeL4([checklistDraft()])
  await l4.autoPromote(NOW, { events: [], regression: OK_REG() })
  const db = JSON.parse(fs.readFileSync(L4_FILE, 'utf8'))
  assert.equal(db.drafts[0].state, 'draft')
})

test('L4 自动变更一键恢复：面板回滚还原草稿状态', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true, evalIntervalMs: 1 } })
  writeL4([ruleDraft()])
  await l4.autoPromote(NOW, { events: [], regression: OK_REG() })
  const st = autonomy.loadAutonomyState()
  const h = (st.history || []).find((x) => x.kind === 'l4-change' && x.ruleId === 'l4-rule1')
  assert.ok(h)
  assert.equal(JSON.parse(fs.readFileSync(L4_FILE, 'utf8')).drafts[0].state, 'shadow')
  const rb = await l4.rollbackL4Change(h.id, { now: NOW + 2000 })
  assert.equal(rb.ruleId, 'l4-rule1')
  assert.equal(JSON.parse(fs.readFileSync(L4_FILE, 'utf8')).drafts[0].state, 'draft')
  assert.ok(autonomy.loadAutonomyState().history.some((x) => x.kind === 'l4-manual-rollback' && x.refId === h.id))
})

test('v4.2 来源门控与唯一主归因：自动 confirmed 只记疑似，非主归因只记命中，missed-only 不进覆盖率分母', () => {
  const hit = (callId, ruleId, action, severityNum, t) => ({
    eventId: `v42h-${callId}-${ruleId}`, kind: 'warn', t, sessionId: 's-auto', callId,
    hits: [{ ruleId, action, severityNum }],
  })
  const events = [
    { eventId: 'v42h-c1', kind: 'warn', t: NOW - 3 * DAY, sessionId: 's-auto', callId: 'c1', hits: [{ ruleId: 'G5', action: 'block', severityNum: 3 }, { ruleId: 'G2', action: 'warn', severityNum: 1 }] },
    { eventId: 'v42o1', kind: 'outcome', t: NOW - 2 * DAY, sessionId: 's-auto', callId: 'c1', ruleId: 'G5', label: 'confirmed_fp', source: 'human-annotation' },
    { eventId: 'v42o2', kind: 'outcome', t: NOW - 2 * DAY, sessionId: 's-auto', callId: 'c1', ruleId: 'G2', label: 'confirmed_tp', source: 'independent-check' },
    hit('c2', 'G2', 'warn', 1, NOW - 3 * DAY),
    { eventId: 'v42o3', kind: 'outcome', t: NOW - 2 * DAY, sessionId: 's-auto', callId: 'c2', ruleId: 'G2', label: 'confirmed_fp', source: 'independent-check' },
    { eventId: 'v42o4', kind: 'outcome', t: NOW - 2 * DAY, sessionId: 's-auto', callId: 'c3', ruleId: 'G15', label: 'missed', source: 'human-annotation' },
  ]
  const entries = autonomy.entriesBetween(events, NOW - 7 * DAY, NOW, autonomy.eventsOutcomes(events, NOW))
  const g5 = autonomy.summarizeEntries(entries.filter((e) => e.ruleId === 'G5'))
  assert.equal(g5.hits, 1)
  assert.equal(g5.confirmedFp, 1)
  assert.equal(g5.fpRate, 1)
  assert.equal(g5.coverage, 1)
  const g2 = autonomy.summarizeEntries(entries.filter((e) => e.ruleId === 'G2'))
  assert.equal(g2.hits, 2)
  assert.equal(g2.confirmedTp, 0)
  assert.equal(g2.suspectedFp, 1)
  assert.equal(g2.fpRate, null)
  assert.equal(g2.coverage, 0)
  const g15 = autonomy.summarizeEntries(entries.filter((e) => e.ruleId === 'G15'))
  assert.equal(g15.hits, 0)
  assert.equal(g15.missed, 1)
  assert.equal(g15.uniqueCalls, 0)
  assert.equal(g15.coverage, null)
  const m = autonomy.computeMetrics(events, NOW, { windowDays: 7 })
  assert.equal(m.totalHits, 3)
  assert.equal(m.confirmedTp, 0)
  assert.equal(m.confirmedFp, 1)
  assert.equal(m.suspectedFp, 1)
  assert.equal(m.missed, 1)
  // 控制面显式 ruleId 优先作主归因：同一 callId 命中 G2/G5，人工显式标 G2 → G2 为主，G5 只记命中
  const ex = [
    { eventId: 'v42h-c4', kind: 'warn', t: NOW - 3 * DAY, sessionId: 's-auto', callId: 'c4', hits: [{ ruleId: 'G2', action: 'warn', severityNum: 1 }, { ruleId: 'G5', action: 'block', severityNum: 3 }] },
    { eventId: 'v42o5', kind: 'outcome', t: NOW - 2 * DAY, sessionId: 's-auto', callId: 'c4', ruleId: 'G2', label: 'confirmed_tp', source: 'human-annotation' },
  ]
  const en = autonomy.entriesBetween(ex, NOW - 7 * DAY, NOW, autonomy.eventsOutcomes(ex, NOW))
  assert.equal(en.find((e) => e.ruleId === 'G2').primary, true)
  assert.equal(en.find((e) => e.ruleId === 'G5').primary, false)
})

test('v4.2 共享自动变更配额：autonomy 用完本周期配额后 L4 本周期不得再自动变更', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true, weakMinHits: 2 } })
  writeL4([ruleDraft()])
  const events = [
    mkHit('warn', 'q1', 'G2', 'warn', NOW - 10 * DAY),
    mkHit('warn', 'q2', 'G2', 'warn', NOW - 9 * DAY),
    mkHit('warn', 'q3', 'G2', 'warn', NOW - 3 * DAY),
    mkHit('warn', 'q4', 'G2', 'warn', NOW - 2 * DAY),
  ]
  const r = await autonomy.runAutonomyCycle({ now: NOW, events, regression: OK_REG(), force: true })
  assert.equal(r.mode, 'applied')
  await l4.autoPromote(NOW + 1000, { events: [], regression: OK_REG() })
  const db = JSON.parse(fs.readFileSync(L4_FILE, 'utf8'))
  assert.equal(db.drafts[0].state, 'draft')
})

test('v4.2 L4 shadow→warn 再查跨 ≥3 会话；L4 检查项自动启用也过固定回归门', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true, upgradeMinConfirmedTp: 2, upgradeMinHits: 2, minEvalCycles: 1, evalIntervalMs: 1 } })
  writeL4([ruleDraft({ state: 'shadow', supportSessions: ['s1'], supportCount: 1, caseLibrary: { positive: 5, negative: 10, boundary: 5 } })])
  const events = [
    mkL4Hit('shadow-hit', 'y1', 'l4-rule1', NOW - DAY),
    mkL4Hit('shadow-hit', 'y2', 'l4-rule1', NOW - DAY + 1000),
    mkOutcome('y1', 'l4-rule1', 'confirmed_tp', NOW - 500),
    mkOutcome('y2', 'l4-rule1', 'confirmed_tp', NOW - 400),
  ]
  await l4.autoPromote(NOW, { events, regression: OK_REG() })
  assert.equal(JSON.parse(fs.readFileSync(L4_FILE, 'utf8')).drafts[0].state, 'shadow')
  resetGuard()
  writeGuard({ autonomy: { enabled: true, evalIntervalMs: 1 } })
  writeL4([checklistDraft()])
  await l4.autoPromote(NOW, { events: [], regression: { ok: false, error: 'normal 误报' } })
  assert.equal(JSON.parse(fs.readFileSync(L4_FILE, 'utf8')).drafts[0].state, 'draft')
})

test('v4.2 L4 变更后出现 missed：安全回滚并记 auto-decision safety-rollback', async () => {
  resetGuard()
  writeGuard({ autonomy: { enabled: true, evalIntervalMs: 1 } })
  const before = { state: 'shadow', action: 'warn', promotedAt: new Date(NOW - 2 * DAY).toISOString(), shadowSince: new Date(NOW - 2 * DAY).toISOString(), confirmedBy: 'auto', auto: true }
  writeAutonomy(baseState({
    history: [{ id: 'l4-h1', kind: 'l4-change', draftId: 'l4-rule1', ruleId: 'l4-rule1', fromAction: 'shadow', toState: 'active', toAction: 'warn', at: NOW - 1000, applied: true, before, type: 'upgrade', rolledBack: false }],
    lastL4EvalAt: NOW - 500,
  }))
  writeL4([ruleDraft({ state: 'active', action: 'warn', auto: true, confirmedBy: 'auto', promotedAt: new Date(NOW - 1000).toISOString() })])
  const r = await l4.autoPromote(NOW, { events: [mkOutcome('c1', 'l4-rule1', 'missed', NOW - 500)], regression: OK_REG() })
  assert.equal(r.drafts[0].state, 'shadow')
  const st = autonomy.loadAutonomyState()
  assert.ok(st.history.some((h) => h.kind === 'l4-safety-rollback' && h.ruleId === 'l4-rule1'))
  const evs = await ledgerMod.readLedgerAll(7, { now: NOW + 1000 })
  assert.ok(evs.some((e) => e.kind === 'auto-decision' && e.ruleId === 'l4-rule1' && e.reason === 'safety-rollback'))
})

test('v4.2 L4 shadow→off：autoOff 默认关闭，开启后需两窗 confirmed_fp≥3 且 tp=0/missed=0', async () => {
  const mkOffEvents = () => {
    const evs = []
    for (const win of [10, 2]) {
      for (let i = 0; i < 3; i++) {
        const t = NOW - win * DAY + i * 1000
        evs.push(mkL4Hit('shadow-hit', `off-${win}-${i}`, 'l4-rule1', t))
        evs.push(mkOutcome(`off-${win}-${i}`, 'l4-rule1', 'confirmed_fp', t + 500))
      }
    }
    return evs
  }
  resetGuard()
  writeGuard({ autonomy: { enabled: true, evalIntervalMs: 1 } })
  writeL4([ruleDraft({ state: 'shadow' })])
  await l4.autoPromote(NOW, { events: mkOffEvents(), regression: OK_REG() })
  assert.equal(JSON.parse(fs.readFileSync(L4_FILE, 'utf8')).drafts[0].state, 'shadow')
  resetGuard()
  writeGuard({ autonomy: { enabled: true, evalIntervalMs: 1, autoOff: true } })
  writeL4([ruleDraft({ state: 'shadow' })])
  await l4.autoPromote(NOW, { events: mkOffEvents(), regression: OK_REG() })
  assert.equal(JSON.parse(fs.readFileSync(L4_FILE, 'utf8')).drafts[0].state, 'rejected')
})

test('v4.2 开关关闭只记 guard-toggle；L4 人工操作记 manual-override；/outcome 来源固定 human-annotation', () => {
  const src = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const toggle = src.slice(src.indexOf("path: '/api/dsh-agent-guard/guard'"), src.indexOf("}, 'dsh-agent-guard.toggle'"))
  assert.ok(toggle.includes("kind: 'guard-toggle'"))
  assert.ok(!toggle.includes('manual-override'))
  for (const via of ['web-l4-confirm', 'web-l4-reject', 'web-l4-destination', 'web-l4-rollback']) assert.ok(src.includes("via: '" + via + "'"))
  assert.ok(src.includes("source: 'human-annotation'"))
})
