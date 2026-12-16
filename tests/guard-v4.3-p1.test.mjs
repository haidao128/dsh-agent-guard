// tests/guard-v4.3-p1.test.mjs — v4.3 P1 单测：自定义规则 / 环境探测状态机 / 后置检查 / L3→L4 直通
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-p1-'))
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

const rules = await import('../lib/rules.js')
const core = await import('../lib/core.js')
const envProbe = await import('../lib/env-probe.js')
const postcheck = await import('../lib/postcheck.js')
const mistakes = await import('../lib/mistakes.js')
const l4 = await import('../lib/l4.js')
const paths = await import('../lib/paths.js')
const customRules = await import('../lib/custom-rules.js')

test('P1 自定义规则：声明式校验、命中、硬闸不可覆盖', () => {
  const { rules: custom, errors } = customRules.validateCustomRules([
    { id: 'C-demo', title: '禁止写 secret', action: 'warn', pack: 'general', severity: 'low', match: { tools: ['write'], pathGlobs: ['**/secret/**'] } },
    { id: 'G1', title: '伪装硬闸', action: 'off', match: { tools: ['*'] } },
    { id: 'C-bad', title: '坏动作', action: 'off', match: {} },
  ])
  assert.equal(custom.length, 1)
  assert.equal(custom[0].id, 'C-demo')
  assert.ok(errors.length >= 2)
  const { config } = rules.validateRulesConfig({ customRules: custom })
  const ws = path.join(tmp, 'p1-ws')
  fs.mkdirSync(path.join(ws, 'secret'), { recursive: true })
  const r = core.evaluate({ name: 'write', arguments: { file_path: path.join(ws, 'secret', 'a.md'), content: 'x' }, agent: { session: { id: 's1' } } }, {
    workspace: ws, rulesConfig: config, forceEnabled: true, fileMtimes: new Map(), writtenFiles: new Set(),
  })
  assert.ok(r.shadowHits.some((h) => h.rule === 'C-demo' && h.action === 'shadow' && h.severity === 'low' && h.custom === true))
  assert.ok(!r.hits.some((h) => h.rule === 'C-demo'))
  // 硬闸配置不可覆盖
  const hard = rules.validateRulesConfig({ rules: { G1: { action: 'off' } } })
  assert.ok(hard.errors.some((e) => e.includes('硬闸 G1')))
  assert.equal(rules.effectiveAction('G1', { config: hard.config }), 'block')
  assert.deepEqual(rules.offRuleIds({ config: { rules: { G5: { action: 'off' } } } }), ['G5'])
})

test('P1 环境探测：连续成功两轮启用、失败停用并一次性提示、人工覆盖优先', () => {
  fs.rmSync(paths.ENV_PROBE_FILE, { force: true })
  const ok = () => ({ dsh: true, qq: true, windows: true })
  const fail = () => ({ dsh: true, qq: false, windows: true })
  envProbe.runEnvProbe({ force: true, probe: ok, now: 1000 })
  // 首次探测成功兼容旧行为立即启用（尚未失败过）
  let st = envProbe.loadEnvProbeState()
  assert.equal(st.packs.qq.enabled, true)
  envProbe.runEnvProbe({ force: true, probe: fail, now: 2000 })
  st = envProbe.loadEnvProbeState()
  assert.equal(st.packs.qq.enabled, false)
  assert.equal(st.packs.qq.hadSuccess, true)
  assert.equal(envProbe.takeEnvProbeMessages().length, 1)
  assert.equal(envProbe.takeEnvProbeMessages().length, 0)
  // 失败后一次成功不启用，连续两次才启用
  envProbe.runEnvProbe({ force: true, probe: ok, now: 3000 })
  assert.equal(envProbe.effectiveEnvPacks({ packs: {} }, envProbe.loadEnvProbeState()).qq, false)
  envProbe.runEnvProbe({ force: true, probe: ok, now: 4000 })
  assert.equal(envProbe.effectiveEnvPacks({ packs: {} }, envProbe.loadEnvProbeState()).qq, true)
  // 人工覆盖优先
  assert.equal(envProbe.effectiveEnvPacks({ packs: { qq: false } }, envProbe.loadEnvProbeState()).qq, false)
  assert.equal(envProbe.effectiveEnvPacks({ packs: { dsh: false } }, envProbe.loadEnvProbeState()).dsh, false)
})

test('P1 后置检查：失败退出码 / 写后读回 / 临时残留', () => {
  const ws = path.join(tmp, 'p1-post')
  fs.mkdirSync(ws, { recursive: true })
  const f = path.join(ws, 'ok.md')
  fs.writeFileSync(f, 'hello\n', 'utf8')
  const good = postcheck.checkPostResult(
    { name: 'write', arguments: { file_path: f, content: 'hello\n' } },
    { content: 'hello\n' }, { workspace: ws },
  )
  assert.deepEqual(good, [])
  const mismatch = postcheck.checkPostResult(
    { name: 'write', arguments: { file_path: f, content: 'different' } },
    { content: 'different' }, { workspace: ws },
  )
  assert.ok(mismatch.some((x) => x.kind === 'readback' && x.ruleId === 'POST-READBACK'))
  const tempF = path.join(ws, 'probe-test.tmp')
  fs.writeFileSync(tempF, 'x', 'utf8')
  const temp = postcheck.checkPostResult(
    { name: 'write', arguments: { file_path: tempF, content: 'x' } },
    { content: 'x' }, { workspace: ws },
  )
  assert.ok(temp.some((x) => x.kind === 'temp-leftover' && x.ruleId === 'POST-TMP'))
  const failed = postcheck.checkPostResult(
    { name: 'pwsh', arguments: { command: 'exit 2' } },
    { content: '[exit code: 2]' }, { workspace: ws },
  )
  assert.ok(failed.some((x) => x.kind === 'failed-exit' && x.ruleId === 'POST-EXIT'))
  assert.ok(postcheck.formatPostFinding(failed[0]).startsWith('后置检查：'))
})

test('P1 L3→L4：跨 3 会话确认错题自动生成草稿且去重', async () => {
  fs.rmSync(paths.MISTAKES_FILE, { force: true })
  fs.rmSync(paths.RULES_L4_FILE, { force: true })
  const mk = { version: 3, records: [] }
  for (const sid of ['s1', 's2', 's3']) {
    mistakes.recordError(mk, { type: 'OUTLINE_MISS', ruleId: 'G2', severity: 3, evidence: '忘记先写大纲', mode: 'confirm', sessionId: sid })
  }
  await mistakes.saveMistakes(mk)
  const db = { version: 1, drafts: [] }
  const n = await l4.generateMistakeDrafts(db, Date.now())
  assert.equal(n, 1)
  const d = db.drafts[0]
  assert.ok(d.semanticKey.startsWith('l3:OUTLINE_MISS:G2'))
  assert.equal((d.provenance && d.provenance.experienceId) !== undefined, true)
  assert.ok(Array.isArray(d.supportSessions) && d.supportSessions.length >= 3)
  const again = await l4.generateMistakeDrafts(db, Date.now())
  assert.equal(again, 0)
  assert.equal(db.drafts.length, 1)
})
