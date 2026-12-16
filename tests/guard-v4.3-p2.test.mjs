// tests/guard-v4.3-p2.test.mjs — v4.3 P2 单测：内部能力白名单 / G6 快照批次 / 控制面审计 / 只读审计数据
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-p2-'))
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

const paths = await import('../lib/paths.js')
const cap = await import('../lib/internal-capability.js')
const snapshot = await import('../lib/snapshot.js')
const l4 = await import('../lib/l4.js')
const ledgerMod = await import('../lib/ledger.js')
const index = await import('../lib/index.js')

test('P2 内部能力白名单：允许指定路径、拒绝越权/未知模块、留审计', () => {
  cap.resetInternalCapabilityAudit()
  const seen = []
  cap.setInternalCapabilityAuditSink((e) => seen.push(e))
  cap.internalWriteFileSync('control-plane', paths.GUARD_CONFIG, '{"enabled":true}\n', 'utf8')
  assert.ok(fs.existsSync(paths.GUARD_CONFIG))
  assert.equal(seen.at(-1).ok, true)
  assert.equal(seen.at(-1).moduleId, 'control-plane')
  // agent 工具通道没有内部能力身份
  assert.throws(() => cap.internalWriteFileSync('tools', paths.GUARD_CONFIG, 'x', 'utf8'), (e) => e?.code === 'E_GUARD_CAPABILITY')
  // 越权写入其他模块的文件
  assert.throws(() => cap.internalWriteFileSync('rules-control', paths.LEDGER_DIR + path.sep + 'x.jsonl', 'x', 'utf8'), (e) => e?.code === 'E_GUARD_CAPABILITY')
  // 非法操作（模块未授权 append）
  assert.throws(() => cap.internalAppendFileSync('control-plane', paths.GUARD_CONFIG, 'x', 'utf8'), (e) => e?.code === 'E_GUARD_CAPABILITY')
  const audit = cap.getInternalCapabilityAudit()
  assert.ok(audit.some((e) => e.ok === false && e.moduleId === 'tools' && e.reason === 'unknown-module'))
  assert.ok(seen.some((e) => e.ok === false))
})

test('P2 G6 快照批次：同任务同指纹同窗口复用，变更/过期不复用，重要标记升级', async () => {
  const ws = path.join(tmp, 'g6-ws')
  fs.mkdirSync(ws, { recursive: true })
  const file = path.join(ws, 'config.json')
  fs.writeFileSync(file, '{"v":1}', 'utf8')
  const batchKey = snapshot.snapshotBatchKey({ sessionId: 'p2-sid', taskId: 'p2-task', targets: [file], version: snapshot.SNAPSHOT_BATCH_VERSION })
  const first = await snapshot.takeSnapshot([file], 'p2-batch', { batchKey })
  assert.equal(first.reused, false)
  assert.ok(first.dir && first.records.length === 1)
  const second = await snapshot.takeSnapshot([file], 'p2-batch', { batchKey })
  assert.equal(second.reused, true)
  assert.equal(second.dir, first.dir)
  const third = await snapshot.takeSnapshot([file], 'p2-batch', { batchKey, important: true })
  assert.equal(third.reused, true)
  assert.equal(third.important, true)
  // 目标内容变了 → 指纹变 → 必须重新快照
  fs.writeFileSync(file, '{"v":2,"changed":true}', 'utf8')
  const future = new Date(Date.now() + 2000)
  fs.utimesSync(file, future, future)
  const fourth = await snapshot.takeSnapshot([file], 'p2-batch', { batchKey })
  assert.equal(fourth.reused, false)
  assert.notEqual(fourth.dir, first.dir)
  // 窗口过期 → 不复用（构造一次复用窗口 0）
  const fifth = await snapshot.takeSnapshot([file], 'p2-batch', { batchKey, reuseWindowMs: 0 })
  assert.equal(fifth.reused, false)
})

test('P2 控制面 ownerOnly：非 owner 403 且 guard.log 留拒绝审计（不记请求正文）', async () => {
  const routes = new Map()
  const disposers = []
  const ctx = {
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    on() { return () => {} },
    inject() { return () => {} },
    get() { return undefined },
    tools: { register(def) { return () => {} }, guard(fn) { return () => {} } },
    systemPrompt: { section() { return () => {} } },
    webServer: { register(def) { routes.set(def.path, def); return () => {} } },
    logger: { info() {}, warn() {}, error() {} },
  }
  index.apply(ctx)
  const route = routes.get('/api/dsh-agent-guard/config')
  assert.ok(route && route.auth === 'required')
  let status = 0
  let payload = ''
  const res = {
    writeHead(code) { status = code },
    end(chunk) { payload += chunk ? String(chunk) : '' },
  }
  await route.handler({ method: 'GET', url: '/api/dsh-agent-guard/config' }, res, { principal: { kind: 'agent' } })
  assert.equal(status, 403)
  assert.equal(JSON.parse(payload).ok, false)
  await new Promise((r) => setTimeout(r, 150))
  const logText = fs.readFileSync(paths.GUARD_LOG, 'utf8')
  assert.match(logText, /control-denied: GET \/api\/dsh-agent-guard\/config peer=agent/)
  // owner 放行（GET 只读）
  status = 0
  payload = ''
  await route.handler({ method: 'GET', url: '/api/dsh-agent-guard/config' }, res, { principal: { kind: 'owner' } })
  assert.equal(status, 200)
  assert.equal(JSON.parse(payload).ok, true)
  for (const d of disposers) { try { d() } catch { /* ignore */ } }
})

test('P2 报告只读审计数据：AOI 证据 / 自动决策 / 影子 / 聚合 / 内部审计', async () => {
  // 准备一条 ledger 记录 + 一条 shadow 事件 + 审计写
  const l = new ledgerMod.Ledger()
  const now = Date.now()
  await l.append('p2-report-sid', { kind: 'shadow-hit', tool: 'write', callId: 'call-p2-shadow', rules: ['C-demo'], hits: [{ ruleId: 'C-demo', action: 'shadow' }], taskProfile: 'coding', featureSummary: { targets: ['a.md'] }, t: now })
  await l.append('p2-report-sid', { kind: 'result', tool: 'write', failed: false, callId: 'call-p2-shadow', taskProfile: 'coding' })
  cap.resetInternalCapabilityAudit()
  cap.internalWriteFileSync('control-plane', paths.GUARD_CONFIG, '{"enabled":true,"rulesMode":"v9"}\n', 'utf8')
  const r = await l4.buildReport(now + 1000)
  assert.ok(r.audit && typeof r.audit === 'object')
  for (const k of ['aoi', 'autoDecisions', 'shadowRecent', 'aggregates', 'capabilityAudit', 'denied']) assert.ok(k in r.audit)
  assert.ok(r.audit.shadowRecent.some((x) => x.callId === 'call-p2-shadow' && x.ruleId === 'C-demo'))
  assert.ok(r.audit.capabilityAudit.some((x) => x.moduleId === 'control-plane' && x.ok === true))
})
