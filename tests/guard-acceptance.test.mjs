// tests/guard-acceptance.test.mjs — v4 §6 端到端验收（隔离 HOME，真实模块 + 真实固定回归 runner，不碰真实数据）
// 覆盖：高频无后果规则自动降 shadow → auto-decision → 通知队列 ≤60 字 → task_brief 摘要可见并消费
//       → task_close 摘要同队列规则 → 面板回滚恢复原档；L4 shadow→warn 两评估周期 → auto-decision → 回滚。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-accept-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp
process.env.APPDATA = path.join(tmp, 'AppData', 'Roaming')
process.env.LOCALAPPDATA = path.join(tmp, 'AppData', 'Local')
process.env.DSH_HOME = path.join(tmp, '.dsh')
process.env.DSH_AGENT_GUARD_QQ_OPENID = ''
const guardDir = path.join(tmp, '.dsh-agent-guard')
for (const d of [guardDir, process.env.DSH_HOME, path.join(tmp, '.dsh-qqbot', 'workspace'), path.join(tmp, '.memory', 'projects', 'active'), path.join(tmp, '.memory', 'outlines')]) {
  fs.mkdirSync(d, { recursive: true })
}

const autonomy = await import('../lib/autonomy.js')
const core = await import('../lib/core.js')
const l4 = await import('../lib/l4.js')
const taskguard = await import('../lib/taskguard.js')
const ledgerMod = await import('../lib/ledger.js')

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.now()
const GUARD_JSON = path.join(guardDir, 'guard.json')
const L4_FILE = path.join(guardDir, 'rules.l4.json')
const LEDGER_DIR = path.join(guardDir, 'ledger')
const writeGuard = (obj) => fs.writeFileSync(GUARD_JSON, JSON.stringify(obj), 'utf8')
const writeL4 = (drafts) => fs.writeFileSync(L4_FILE, JSON.stringify({ version: 1, drafts }, null, 2), 'utf8')

function resetGuard() {
  for (const f of ['autonomy.json', 'auto-quota.json', 'notices.json', 'rules.json', 'rules.l4.json', 'rules-l4.json', 'exemptions.json', 'mistakes.json', 'task-state.json', 'pending-check.json', 'checks-ingested.json']) {
    try { fs.rmSync(path.join(guardDir, f), { force: true }) } catch { /* ignore */ }
  }
  for (const d of [LEDGER_DIR, path.join(guardDir, 'checks')]) {
    try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  core.resetAutoPolicyCache()
}

const mkHit = (callId, ruleId, action, t) => ({
  eventId: `acc-${callId}-${ruleId}`, t, sessionId: 's-accept', kind: action === 'warn' ? 'warn' : (action === 'shadow' ? 'shadow-hit' : 'block'),
  tool: 'edit', rules: [ruleId], callId,
  hits: [{ ruleId, action, severityNum: action === 'block' ? 3 : 1 }],
})

const l4Draft = (over = {}) => ({
  id: 'l4-rule1', title: '以后改护栏代码前必须先跑 snapshot.mjs 备份', evidence: '每次改完先跑 snapshot.mjs',
  pattern: 'snapshot\\.mjs', patternCandidate: 'snapshot\\.mjs',
  patternValidation: { passed: true, negativeHits: 0, boundaryHits: 0, positives: 5, sampleCount: 5, negativesChecked: 17, boundariesChecked: 8, reason: 'ok' },
  destination: 'rule', semanticKey: 'l4:snapshot-backup', experienceId: 'l4-rule1', action: 'warn', state: 'shadow',
  createdAt: new Date(NOW - 2 * DAY).toISOString(), shadowSince: new Date(NOW - DAY).toISOString(),
  hits: 0, falsePositives: 0, confirmedTp: 0, shadowHits: 0, confirmedFp: 0, missed: 0,
  provenance: { confirmed: false, contextSamples: ['独立任务样本：改护栏前先跑 snapshot.mjs 备份'] },
  supportSessions: ['s1', 's2', 's3'], supportCount: 3,
  caseLibrary: { positive: 5, negative: 10, boundary: 5 },
  ...over,
})

function makeTaskTools() {
  const defs = []
  taskguard.registerTaskTools({ tools: { register(def) { defs.push(def); return () => {} } } }, { ledger: new ledgerMod.Ledger() }, () => {})
  const brief = defs.find((d) => d.name === 'task_brief')
  const close = defs.find((d) => d.name === 'task_close')
  const exec = { agent: { session: { header: { cwd: path.join(tmp, '.dsh-qqbot', 'workspace') }, id: 's-accept' } } }
  return { brief, close, exec }
}

test('验收 1：高频无后果低风险规则自动降 shadow→auto-decision→通知→brief 消费→close 队列→面板恢复', async () => {
  resetGuard()
  writeGuard({ enabled: true, rulesMode: 'v9', autonomy: { enabled: true } })
  fs.mkdirSync(LEDGER_DIR, { recursive: true })
  const ledgerFile = path.join(LEDGER_DIR, 'accept-g14.events.jsonl')

  // 阶段 A：G14（severity=low，初始 shadow，固定回归集里只有 shadow 边界样本）先凭
  // confirmed_tp 证据自动升格为 warn，作为“高频无后果规则”的起点；全程真实 runner 参与。
  const up = []
  for (let i = 0; i < 20; i++) up.push({ eventId: `gu-${i}`, t: NOW - 2 * DAY + i, sessionId: 's-accept', kind: 'shadow-hit', tool: 'write', callId: `u${i}`, rules: ['G14'], hits: [{ ruleId: 'G14', action: 'shadow', severityNum: 2 }] })
  for (let i = 0; i < 5; i++) up.push({ eventId: `go-${i}`, t: NOW - 1 * DAY + i, sessionId: 's-accept', kind: 'outcome', callId: `u${i}`, ruleId: 'G14', label: 'confirmed_tp', source: 'human' })
  fs.writeFileSync(ledgerFile, up.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
  const up1 = await autonomy.runAutonomyCycle({ now: NOW + 1000, force: true })
  assert.equal(up1.mode, 'noop', JSON.stringify(up1.gateLog))
  const up2 = await autonomy.runAutonomyCycle({ now: NOW + 2000, force: true })
  assert.equal(up2.mode, 'applied', JSON.stringify(up2.gateLog))
  let st = autonomy.loadAutonomyState()
  assert.equal(st.policy.G14.action, 'warn')
  const upNote = autonomy.consumeChangeSummary(NOW + 2500)
  assert.ok(upNote.includes('G14'), upNote)

  // 阶段 B：连续两个完整不重叠 7 天窗口各有 20 次 warn 命中，confirmed_tp=0、missed=0。
  // 用真实账本文件 + 真实包内回归 runner 走弱证据降级（G2/G9/G10 各覆盖固定 danger 用例，
  // 降级会被 18/18 硬门禁正确拒绝；G14 在固定集中只对应 shadow 边界样本，门禁可通过）。
  const now2 = NOW + 3 * DAY
  const evs = []
  const pushHit = (id, ruleId, action, t) => {
    const h = mkHit(id, ruleId, action, t)
    h.tool = 'write'
    h.hits[0].severityNum = 2
    evs.push(h)
  }
  for (let i = 0; i < 20; i++) pushHit(`p${i}`, 'G14', 'warn', now2 - 10 * DAY + i)
  for (let i = 0; i < 20; i++) pushHit(`c${i}`, 'G14', 'warn', now2 - 2 * DAY + i)
  fs.writeFileSync(ledgerFile, evs.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')

  const r = await autonomy.runAutonomyCycle({ now: now2, force: true })
  assert.equal(r.mode, 'applied', JSON.stringify(r.gateLog))
  st = autonomy.loadAutonomyState()
  assert.equal(st.policy.G14.action, 'shadow')
  assert.equal(st.policy.G14.fromAction, 'warn')

  const all = await ledgerMod.readLedgerAll(7, { now: now2 + 3000 })
  assert.ok(all.some((e) => e.kind === 'auto-decision' && e.ruleId === 'G14' && e.fromAction === 'warn' && e.toAction === 'shadow' && e.applied === true))

  const queue = autonomy.loadNotices().queue
  assert.equal(queue.length, 1)
  const text = autonomy.formatNotice(queue[0])
  assert.ok(text.length <= 60)
  assert.ok(text.includes('G14'))

  const { brief, close, exec } = makeTaskTools()
  const briefOut = String(await brief.execute({ goal: '端到端验收自动降噪', where: '临时 HOME', done: '通知可见', existing: 'acceptance-outline.md' }, exec))
  assert.ok(briefOut.includes(text), briefOut)
  const briefOut2 = String(await brief.execute({ goal: '端到端验收自动降噪', where: '临时 HOME', done: '通知只发一次', existing: 'acceptance-outline.md' }, exec))
  assert.ok(briefOut2.includes('最近自动变更：无'), briefOut2)

  // 第二条通知由 task_close 消费，验证收尾摘要也走同一队列
  autonomy.enqueueNotice({ ruleId: 'G9', fromAction: 'warn', toAction: 'shadow', reason: '验收收尾摘要', now: now2 + 1000 })
  const q2 = autonomy.loadNotices().queue
  const text2 = autonomy.formatNotice(q2[q2.length - 1])
  const closeOut = String(await close.execute({ mode: 'none', summary: '验收：task_close 摘要走通知队列' }, exec))
  assert.ok(closeOut.includes(text2), closeOut)

  // 面板一键恢复（ownerOnly /autonomy/rollback 调用的同一函数）：恢复最近这次降级
  const h = [...st.history].reverse().find((x) => x.kind === 'auto-change' && x.ruleId === 'G14')
  assert.ok(h)
  const rb = autonomy.rollbackChange(h.id, { now: now2 + 2000 })
  assert.equal(rb.fromAction, 'shadow')
  assert.equal(rb.toAction, 'warn')
  core.resetAutoPolicyCache()
  assert.equal(core.loadAutoPolicySync().G14, 'warn')
})

test('验收 2：L4 shadow→warn 两评估周期→auto-decision→回滚，真实回归 runner 全程参与', async () => {
  resetGuard()
  writeGuard({ enabled: true, rulesMode: 'v9', autonomy: { enabled: true, evalIntervalMs: 1, upgradeMinConfirmedTp: 5, upgradeMinHits: 20, minEvalCycles: 2 } })
  writeL4([l4Draft()])
  fs.mkdirSync(LEDGER_DIR, { recursive: true })
  const lines = []
  for (let i = 0; i < 20; i++) lines.push(JSON.stringify({ eventId: `l4h-${i}`, t: NOW - DAY + i, sessionId: 's-l4', kind: 'shadow-hit', tool: 'edit', callId: `y${i}`, rules: ['l4-rule1'] }))
  for (let i = 0; i < 5; i++) lines.push(JSON.stringify({ eventId: `l4o-${i}`, t: NOW - 500 + i, sessionId: 's-l4', kind: 'outcome', callId: `y${i}`, ruleId: 'l4-rule1', label: 'confirmed_tp', source: 'human' }))
  fs.writeFileSync(path.join(LEDGER_DIR, 'accept-l4.events.jsonl'), lines.join('\n') + '\n', 'utf8')

  await l4.autoPromote(NOW, {})
  assert.equal(JSON.parse(fs.readFileSync(L4_FILE, 'utf8')).drafts[0].state, 'shadow')
  await l4.autoPromote(NOW + 1000, {})
  const db = JSON.parse(fs.readFileSync(L4_FILE, 'utf8'))
  assert.equal(db.drafts[0].state, 'active')
  assert.equal(db.drafts[0].action, 'warn')
  const evs = await ledgerMod.readLedgerAll(7, { now: NOW + 2000 })
  assert.ok(evs.some((e) => e.kind === 'auto-decision' && e.ruleId === 'l4-rule1' && e.applied === true && e.type === 'upgrade'))

  const st = autonomy.loadAutonomyState()
  const h = st.history.find((x) => x.kind === 'l4-change' && x.ruleId === 'l4-rule1')
  assert.ok(h)
  const rb = await l4.rollbackL4Change(h.id, { now: NOW + 2000 })
  assert.equal(rb.ruleId, 'l4-rule1')
  assert.equal(JSON.parse(fs.readFileSync(L4_FILE, 'utf8')).drafts[0].state, 'shadow')
})

test('验收 3：restart_dsh 的长 checkMs 不再把复杂度拖入保守模式；index callStart 在重启通知之后', () => {
  const events = [
    { eventId: 'r1', kind: 'warn', t: NOW - 1000, tool: 'restart_dsh', rules: ['G7'], checkMs: 1500 },
    { eventId: 'r2', kind: 'warn', t: NOW - 1000, tool: 'edit', rules: ['G2'], checkMs: 2 },
  ]
  const c = autonomy.complexityOf({ version: 1, policy: {}, history: [], streak: {}, conservative: false, lastEvalAt: 0, quota: { day: '', dayCount: 0 } }, events, NOW)
  assert.equal(c.conservative, false, JSON.stringify(c.triggers))
  assert.ok(Math.abs(c.avgCheckMs - 2) < 1e-9)
  const src = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const notifyAt = src.indexOf("等待 QQ 通知")
  const restartAt = src.indexOf("await notifyQQ('🛠️ 鱼鱼要重启 DSH 啦")
  const callStartAt = src.indexOf('const callStart = process.hrtime.bigint()')
  const evaluateAt = src.indexOf('result = evaluate(exec')
  assert.ok(restartAt > 0 && callStartAt > restartAt && callStartAt < evaluateAt)
})
