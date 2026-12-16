// v9.3 回归测试：不触碰真实数据（USERPROFILE 指向临时目录后再动态 import）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-test-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp
process.env.APPDATA = path.join(tmp, 'AppData', 'Roaming')
process.env.DSH_HOME = path.join(tmp, '.dsh')
fs.mkdirSync(process.env.DSH_HOME, { recursive: true })

const FAKE_KEY = ['s', 'k', '-', 'a'.repeat(20)].join('')

const paths = await import('../lib/paths.js')
const rules = await import('../lib/rules.js')
const composer = await import('../lib/composer.js')
const profiles = await import('../lib/profiles.js')
const exemptions = await import('../lib/exemptions.js')
const core = await import('../lib/core.js')
const { Ledger } = await import('../lib/ledger.js')
const snapshot = await import('../lib/snapshot.js')
const envMod = await import('../lib/environment.js')
const classify = await import('../lib/task-classify.js')
const pending = await import('../lib/pending.js')
const envProbe = await import('../lib/env-probe.js')

const exec = (name, args, sessionId = 'sess-1') => ({ name, arguments: args, agent: { session: { id: sessionId } } })

test('rules: 硬闸不可覆盖、非法 action/未知规则被拒、合法覆盖生效', () => {
  const { config, errors } = rules.validateRulesConfig({
    rules: {
      G1: { action: 'off' },
      G12: { enabled: false },
      G5: { action: 'shadow' },
      G14: { action: 'warn' },
      G99: { action: 'block' },
    },
    packs: { qq: false, bad: true },
    protectedPaths: ['D:/extra', ''],
    thresholds: { bulkChangeCount: 9 },
  })
  assert.equal(config.rules.G1, undefined)
  assert.equal(config.rules.G12, undefined)
  assert.equal(config.rules.G5.action, 'shadow')
  assert.equal(config.rules.G14.action, 'warn')
  assert.ok(errors.some((e) => e.includes('硬闸 G1')))
  assert.ok(errors.some((e) => e.includes('硬闸 G12')))
  assert.ok(errors.some((e) => e.includes('未知规则 G99')))
  assert.ok(errors.some((e) => e.includes('未知环境包 bad')))
  assert.deepEqual(config.protectedPaths, ['D:/extra'])
  assert.equal(config.thresholds.bulkChangeCount, 9)
  assert.equal(rules.effectiveAction('G1', { config, rulesMode: 'v9' }), 'block')
  assert.equal(rules.effectiveAction('G5', { config, rulesMode: 'v9' }), 'shadow')
  assert.equal(rules.effectiveAction('G5', { config, rulesMode: 'v8' }), 'warn')
  assert.equal(rules.effectiveAction('G14', { config, rulesMode: 'v9', envPacks: { dsh: true, windows: true, qq: false } }), 'warn')
  assert.equal(rules.effectiveAction('G9', { config, rulesMode: 'v9', envPacks: { dsh: true, windows: true, qq: false } }), 'off')
})

test('composer: 总预算硬上限 + 安全句完整 + pending 不计预算 + 环境截断', () => {
  const res = composer.composeInjection({
    envText: '环境'.repeat(100),
    hints: ['提示'.repeat(200)],
    mistakeItems: ['错题A'.repeat(100), '错题B'.repeat(100), '错题C'.repeat(100)],
    pendingText: '续跑'.repeat(200),
  })
  assert.ok(res.withinBudget, `chars=${res.chars}`)
  assert.ok(res.chars <= composer.INJECTION_LIMITS.totalCapChars)
  assert.ok(res.text.includes(composer.SAFETY_LINE))
  assert.equal(res.parts.safety, composer.SAFETY_LINE)
  assert.ok(res.parts.env.length <= composer.INJECTION_LIMITS.envMaxChars)
  assert.ok(res.text.length > res.chars, 'pending 应保留但不计入预算')
  const noMistake = composer.composeInjection({ envText: '环境速查', hints: [] })
  assert.ok(noMistake.text.includes(composer.SAFETY_LINE))
  assert.ok(noMistake.withinBudget)
})

test('profiles: 多标签分类 + 主标签滞回 + chat 不自动降级 + chat→任务立即切回', () => {
  const cls = profiles.classifyProfiles('帮我排查报错并修复', 'lib', '测试通过')
  assert.equal(cls.primary, 'debug')
  assert.equal(cls.lowConfidence, false)

  const init = profiles.initialProfileState(cls)
  const pending = profiles.updateProfileState(init, { primary: 'coding', secondary: [], confidence: 'medium' })
  assert.equal(pending.state.primary, 'debug')
  assert.equal(pending.state.pendingPrimary, 'coding')
  const switched = profiles.updateProfileState(pending.state, { primary: 'coding', secondary: [], confidence: 'medium' })
  assert.equal(switched.state.primary, 'coding')
  assert.ok(switched.state.secondary.includes('debug'))

  const chatTry = profiles.updateProfileState(switched.state, { primary: 'chat', secondary: [], confidence: 'high' })
  assert.equal(chatTry.state.primary, 'coding', '明确聊天不自动降级')

  const chatState = profiles.initialProfileState(profiles.classifyProfiles('你好呀', '', ''))
  assert.equal(chatState.primary, 'chat')
  const back = profiles.updateProfileState(chatState, cls)
  assert.equal(back.state.primary, 'debug', 'chat→任务立即切回')
  assert.ok(profiles.profileHints(back.state).length >= 1)
})

test('exemptions: TTL 上限 24h + 会话隔离', () => {
  const now = Date.now()
  const item = exemptions.createExemption({ ruleId: 'G5', sessionId: 's1', ttlMs: 10 * 24 * 3600 * 1000, now, reason: '测试' })
  assert.ok(item.expiresAt - now <= exemptions.MAX_TTL_MS)
  assert.equal(exemptions.isExempted('G5', 's1', now + 1000), true)
  assert.equal(exemptions.isExempted('G5', 's2', now + 1000), false)
  assert.equal(exemptions.isExempted('G5', 's1', now + exemptions.MAX_TTL_MS + 1), false)
})

test('core: 硬闸 G1 凭据 / G12 控制文件 / G13 保护路径', () => {
  assert.equal(core.hardGuard(exec('bash', { command: 'echo ' + FAKE_KEY })).rule, 'G1')
  assert.equal(core.hardGuard(exec('write', { file_path: paths.RULES_FILE, content: '{}' })).rule, 'G12')
  assert.equal(core.hardGuard(exec('write', { file_path: path.join(process.env.DSH_HOME, '.credentials.yaml'), content: 'x: 1' })).rule, 'G13')
  assert.equal(core.hardGuard(exec('read', { file_path: paths.RULES_FILE })), undefined, '读控制文件不拦')
  assert.equal(core.hardGuard(exec('write', { file_path: path.join(paths.CHECKS_DIR, 'c.json'), content: '{}' })), undefined, '检查产物目录放行')
})

test('core: G14 shadow 命中 + 总开关关闭放行', () => {
  const ws = path.join(tmp, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  const target = path.join(ws, 'existing.txt')
  fs.writeFileSync(target, 'old')
  const r = core.evaluate(exec('write', { file_path: target, content: 'new' }), { workspace: ws, fileMtimes: new Map() })
  assert.ok(r.hits.some((h) => h.rule === 'G14' && h.action === 'shadow'))
  assert.equal(r.decision, 'allow')

  fs.mkdirSync(path.dirname(paths.GUARD_CONFIG), { recursive: true })
  fs.writeFileSync(paths.GUARD_CONFIG, JSON.stringify({ enabled: false, rulesMode: 'v9' }))
  const future = new Date(Date.now() + 5000)
  fs.utimesSync(paths.GUARD_CONFIG, future, future)
  assert.equal(core.guardEnabled(), false)
  assert.equal(core.hardGuard(exec('bash', { command: 'echo ' + FAKE_KEY })), undefined)
  assert.equal(core.evaluate(exec('bash', { command: 'echo ' + FAKE_KEY })).decision, 'allow')

  fs.writeFileSync(paths.GUARD_CONFIG, JSON.stringify({ enabled: true, rulesMode: 'v9' }))
  const future2 = new Date(Date.now() + 10000)
  fs.utimesSync(paths.GUARD_CONFIG, future2, future2)
  assert.equal(core.guardEnabled(), true)
})

test('core: G4 区分本会话自写与他改', () => {
  const ws = path.join(tmp, 'ws-g4')
  fs.mkdirSync(ws, { recursive: true })
  const file = path.join(ws, 'doc.txt')
  fs.writeFileSync(file, 'v1')
  const now = Date.now()
  fs.utimesSync(file, new Date(now), new Date(now))
  const key = paths.normPath(file)
  const state = {
    workspace: ws,
    fileMtimes: new Map([[key, now - 60000]]),
    fileReads: new Map([['sess-1', new Map([[key, now - 60000]])]]),
    fileWriters: new Map([[key, { sid: 'sess-1', mtimeMs: now }]]),
    writtenFiles: new Set([key]),
  }
  const rSelf = core.evaluate(exec('edit', { file_path: file, old_string: 'v1', new_string: 'v2' }, 'sess-1'), state)
  assert.ok(!rSelf.hits.some((h) => h.rule === 'G4'))
  const rOther = core.evaluate(exec('edit', { file_path: file, old_string: 'v1', new_string: 'v2' }, 'sess-2'), state)
  assert.ok(rOther.hits.some((h) => h.rule === 'G4'))
  const rExternal = core.evaluate(exec('edit', { file_path: file, old_string: 'v1', new_string: 'v2' }, 'sess-1'), {
    ...state,
    fileWriters: new Map([[key, { sid: 'sess-1', mtimeMs: now - 30000 }]]),
  })
  assert.ok(rExternal.hits.some((h) => h.rule === 'G4'))
})

test('core: G5 本会话新建临时文件删除豁免、预存文件仍报', () => {
  const ws = fs.mkdtempSync(path.join(process.cwd(), 'guard-g5-test-'))
  try {
    const file = path.join(ws, '_probe.mjs')
    fs.writeFileSync(file, 'x')
    const cmd = `Remove-Item -Force "${file}"`
    const state = { workspace: ws, createdFiles: new Map([[paths.normPath(file), 'sess-g5']]) }
    const rCreated = core.evaluate(exec('pwsh', { command: cmd }, 'sess-g5'), state)
    assert.ok(!rCreated.hits.some((h) => h.rule === 'G5'))
    const rOther = core.evaluate(exec('pwsh', { command: cmd }, 'sess-other'), state)
    assert.ok(rOther.hits.some((h) => h.rule === 'G5'))
    const rUntracked = core.evaluate(exec('pwsh', { command: cmd }, 'sess-g5'), { workspace: ws })
    assert.ok(rUntracked.hits.some((h) => h.rule === 'G5'))
    const tmpDir = path.join(ws, '_tmp')
    fs.mkdirSync(tmpDir)
    const tempFile = path.join(tmpDir, 'ok.txt')
    fs.writeFileSync(tempFile, 'x')
    const rTempDir = core.evaluate(exec('pwsh', { command: `Remove-Item -Force "${tempFile}"` }, 'sess-g5'), { workspace: ws })
    assert.ok(!rTempDir.hits.some((h) => h.rule === 'G5'))
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('core: G7/G11/G9 只在真实动作触发，正文/引号内/文档不触发', () => {
  const ws = path.join(tmp, 'ws-rule-scope')
  fs.mkdirSync(ws, { recursive: true })
  const st = { workspace: ws, fileMtimes: new Map(), writtenFiles: new Set() }
  assert.ok(core.evaluate(exec('restart_dsh', { reason: 'test' }), st).hits.some((h) => h.rule === 'G7'))
  assert.ok(core.evaluate(exec('pwsh', { command: 'restart dsh' }), st).hits.some((h) => h.rule === 'G7'))
  assert.ok(!core.evaluate(exec('write', { file_path: path.join(ws, 'note.md'), content: 'restart dsh' }), st).hits.some((h) => h.rule === 'G7'))
  assert.ok(!core.evaluate(exec('pwsh', { command: 'Write-Output "restart dsh"' }), st).hits.some((h) => h.rule === 'G7'))

  const pub = core.evaluate(exec('pwsh', { command: 'npm publish' }), st)
  assert.ok(pub.hits.some((h) => h.rule === 'G3'))
  assert.ok(pub.hits.some((h) => h.rule === 'G11'))
  assert.ok(!core.evaluate(exec('write', { file_path: path.join(ws, 'note.md'), content: 'npm publish' }), st).hits.some((h) => h.rule === 'G3' || h.rule === 'G11'))
  assert.ok(!core.evaluate(exec('pwsh', { command: 'Write-Output "npm publish"' }), st).hits.some((h) => h.rule === 'G3' || h.rule === 'G11'))
  assert.ok(!core.evaluate(exec('pwsh', { command: 'echo npm publish' }), st).hits.some((h) => h.rule === 'G3' || h.rule === 'G11'))

  const qqWs = paths.QQBOT_WORKSPACE
  fs.mkdirSync(qqWs, { recursive: true })
  // v4.3：探测状态机要求从失败恢复需连续成功 2 轮，测试里主动推进两轮。
  envProbe.runEnvProbe({ force: true })
  envProbe.runEnvProbe({ force: true })
  assert.ok(!core.evaluate(exec('write', { file_path: path.join(qqWs, 'send.md'), content: '![x](generate/image/a.png)' }), st).hits.some((h) => h.rule === 'G9'))
  assert.ok(core.evaluate(exec('send', { message: '![x](generate/image/a.png)' }), st).hits.some((h) => h.rule === 'G9'))
  assert.ok(!core.evaluate(exec('qqbot_send_file', { file_path: path.join(qqWs, 'a.png') }), st).hits.some((h) => h.rule === 'G9'))
})

test('core: G1 占位符不误拦、真实形态仍硬拦', () => {
  const placeholderKey = ['api', '_key=', 'your', '_api', '_key', '_here'].join('')
  assert.equal(core.hasCredential(placeholderKey), false)
  assert.equal(core.hasCredential(['s', 'k', '-', 'x'.repeat(24)].join('')), false)
  assert.equal(core.hasCredential(FAKE_KEY), true)
  assert.equal(core.hardGuard(exec('bash', { command: 'echo ' + FAKE_KEY })).rule, 'G1')
})

test('ledger: 轮转读取 + 事件字段（eventId/policyVersion）', async () => {
  const l = new Ledger(path.join(paths.LEDGER_DIR, 'ledger-test'), { maxBytes: 1024, maxTotalBytes: 100000, retentionDays: 90 })
  for (let i = 0; i < 6; i++) await l.append('s1', { kind: 'result', i, payload: 'x'.repeat(300) })
  const recent = await l.readRecent('s1', 3)
  assert.equal(recent.length, 3)
  assert.equal(recent[2].i, 5)
  assert.ok(recent[0].eventId)
  assert.equal(recent[0].policyVersion, 'v4.1')
  const all = await l.readAll(90)
  assert.ok(all.length >= 6)
})

test('snapshot: 目标缺失跳过、有效目标落盘、Provider 可注册', async () => {
  const src = path.join(tmp, 'src.txt')
  fs.writeFileSync(src, 'hello')
  const snap = await snapshot.takeSnapshot([src, path.join(tmp, 'missing.txt')], 'unit', { important: true })
  assert.equal(snap.records.length, 1)
  assert.equal(snap.skipped.length, 1)
  assert.equal(snap.failures.length, 0)
  assert.equal(snap.important, true)
  const provider = { id: 'test-provider', match: () => true, important: () => false }
  snapshot.registerSnapshotProvider(provider)
  assert.ok(snapshot.listSnapshotProviders().some((p) => p.id === 'test-provider'))
  const fakeTarget = 'C:/Projects/demo/plugins/x.js'
  assert.equal(snapshot.collectSnapshotTargets(core.buildView(exec('write', { file_path: fakeTarget, content: 'x' }))).includes(fakeTarget), true)
  snapshot.resetSnapshotProviders()
  assert.equal(snapshot.listSnapshotProviders().some((p) => p.id === 'test-provider'), false)
})

test('environment/task-classify: 短环境速查 ≤60 字 + 分类输出', async () => {
  await envMod.ensureEnvironment({ dsh: true, windows: true, qq: false })
  const env = envMod.renderEnvironment()
  assert.ok(env.startsWith('环境速查：'))
  assert.ok(env.length <= 60)
  assert.ok(fs.existsSync(paths.ENVIRONMENT_FILE))

  const c = classify.classifyTask('帮我排查报错', 'logs', '定位原因')
  assert.equal(c.type, 'debug')
  assert.ok(classify.formatClassification(c).includes('debug'))
})

test('pending: toolsReady/agentToolsReady 走 getAll() 契约（DSH 0.3）', () => {
  const names = [
    'read', 'write', 'edit', 'pwsh', 'bash', 'grep', 'glob', 'web_search', 'web_fetch',
    'image_generate', 'todo_write', 'task_brief', 'task_close', 'task_check', 'send_message',
    'wait_agent', 'list_agents', 'subagent', 'workflow', 'schedule_list', 'skill', 'present',
  ]
  const server = { getAll: () => names.map((name) => ({ name })) }
  assert.equal(pending.toolsReady({ get: () => server }), true)
  assert.equal(pending.toolsReady({ tools: server }), true)
  assert.equal(pending.toolsReady({ get: () => ({ schemas: () => names.map((name) => ({ name })) }) }), false, '旧 schemas() 契约不认')
  const agentServer = { getAll: () => ['read', 'write', 'pwsh'].map((name) => ({ name })) }
  assert.equal(pending.agentToolsReady({ tools: agentServer }, { id: 'a' }), true)
  assert.equal(pending.agentToolsReady({ tools: { getAll: () => [] } }, { id: 'a' }), false)
  const ptc = { getAll: () => [{ name: 'run_code' }] }
  assert.equal(pending.toolsReady({ tools: ptc }), true)
  assert.equal(pending.agentToolsReady({ tools: ptc }, { id: 'a' }), true)
})
