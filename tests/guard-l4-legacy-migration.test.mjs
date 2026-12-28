// tests/guard-l4-legacy-migration.test.mjs — 旧 L4 记录缺 destination 的迁移（隔离 HOME）
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-l4-mig-'))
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

const l4 = await import('../lib/l4.js')

const L4_FILE = path.join(guardDir, 'rules.l4.json')
const GUARD_FILE = path.join(guardDir, 'guard.json')
const writeL4 = (drafts) => fs.writeFileSync(L4_FILE, JSON.stringify({ version: 1, drafts }, null, 2), 'utf8')
const readL4 = () => JSON.parse(fs.readFileSync(L4_FILE, 'utf8'))
const DAY = 24 * 60 * 60 * 1000

test('loadL4 补齐旧 destination 并落盘：pattern→rule、confirmed→mistake、其余→checklist', async () => {
  writeL4([
    { id: 'l4-old-rule', title: '旧规则（有 pattern）', pattern: 'snapshot\\.mjs', state: 'active', action: 'warn', hits: 0, falsePositives: 0 },
    { id: 'l4-old-check', title: '旧检查项（无 pattern）', state: 'active', action: 'warn', hits: 0, falsePositives: 0 },
    { id: 'l4-old-mistake', title: '旧错题（confirmed 证据）', state: 'active', action: 'warn', provenance: { confirmed: true } },
    { id: 'l4-new-rule', title: '已带 destination 的新规则', pattern: 'npm\\s+publish', destination: 'rule', state: 'active', action: 'warn' },
  ])

  const db = await l4.loadL4()
  const byId = Object.fromEntries(db.drafts.map((d) => [d.id, d]))
  assert.equal(byId['l4-old-rule'].destination, 'rule')
  assert.equal(byId['l4-old-check'].destination, 'checklist')
  assert.equal(byId['l4-old-mistake'].destination, 'mistake')
  assert.equal(byId['l4-new-rule'].destination, 'rule')

  const onDisk = readL4()
  assert.equal(onDisk.drafts.find((d) => d.id === 'l4-old-rule').destination, 'rule')
  assert.equal(onDisk.drafts.find((d) => d.id === 'l4-old-check').destination, 'checklist')
  assert.equal(onDisk.drafts.find((d) => d.id === 'l4-old-mistake').destination, 'mistake')

  // 已迁移的记录缺少 pattern 的会进检查项池（旧数据原先不被任何地方消费）
  assert.ok(l4.activeChecklistItems(10).some((x) => x.id === 'l4-old-check'))
  // 幂等
  const again = await l4.loadL4()
  assert.equal(again.drafts.find((d) => d.id === 'l4-old-check').destination, 'checklist')
})

test('旧 active rule 迁移后能进入零命中淘汰（此前 destination 缺失被永久跳过）', async () => {
  const now = Date.now()
  fs.writeFileSync(GUARD_FILE, JSON.stringify({ autonomy: { enabled: true, evalIntervalMs: 1, minEvalCycles: 2 } }), 'utf8')
  fs.rmSync(path.join(guardDir, 'autonomy.json'), { force: true })
  writeL4([{ id: 'l4-old-rule', title: '旧 active 规则', pattern: 'snapshot\\.mjs', state: 'active', action: 'warn', hits: 0, falsePositives: 0, promotedAt: new Date(now - DAY).toISOString() }])

  // 曝光 ≥20 条（不命中该规则）→ 连续两周期零命中 → active 降 shadow
  const events = Array.from({ length: 20 }, (_, i) => ({ eventId: `e${i}`, t: now - i * 1000, kind: 'warn', sessionId: 's-mig', callId: `c${i}` }))
  const reg = { ok: true }
  await l4.autoPromote(now, { events, regression: reg })
  assert.equal(readL4().drafts[0].destination, 'rule')
  assert.equal(readL4().drafts[0].state, 'active')
  await l4.autoPromote(now + 1000, { events, regression: reg })
  const after = readL4().drafts[0]
  assert.equal(after.state, 'shadow')
  assert.equal(after.action, 'warn')
})
