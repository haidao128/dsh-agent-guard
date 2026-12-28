// guard 0.7.4：auto-continue resume 传 preset setup（DSH 0.4）+ 旧 DSH 兼容
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-resume-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp
process.env.APPDATA = path.join(tmp, 'AppData', 'Roaming')
process.env.DSH_HOME = path.join(tmp, '.dsh')
fs.mkdirSync(process.env.DSH_HOME, { recursive: true })

const pending = await import('../lib/pending.js')

test('buildResumeRequest：读会话 preset → resolve → setup 里 installModelSelection + mount；agentOptions 动态读默认模型', async () => {
  const calls = []
  const current = { provider: 'p1', model: 'm1', reasoningEffort: 'low' }
  const presets = {
    async resolve(id) { calls.push(['resolve', id]); return { id: 'cordis' } },
    async mount(agentCtx, id) { calls.push(['mount', id]) },
  }
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => current }
      if (name === 'agentPresets') return presets
      if (name === 'sessionPersistence') return { stat: async (sid) => ({ header: { id: sid, agentPreset: 'cordis' } }) }
      return undefined
    },
    loadInstallModelSelection: async () => (agentCtx) => { calls.push(['install', agentCtx]) },
  }
  const request = await pending.buildResumeRequest(ctx, 'sess-1')
  assert.deepEqual(calls, [['resolve', 'cordis']])
  assert.equal(request.resumeSessionId, 'sess-1')
  assert.equal(typeof request.setup, 'function')
  Object.assign(current, { provider: 'p2', model: 'm2', reasoningEffort: 'high' })
  assert.equal(request.agentOptions.provider, 'p2')
  assert.equal(request.agentOptions.model, 'm2')
  assert.equal(request.agentOptions.reasoningEffort, 'high')
  const agentCtx = { tag: 'agent-ctx' }
  await request.setup(agentCtx)
  assert.deepEqual(calls, [['resolve', 'cordis'], ['install', agentCtx], ['mount', 'cordis']])
})

test('buildResumeRequest：旧 DSH 没有 agentPresets 时不传 setup，不炸', async () => {
  const request = await pending.buildResumeRequest({ get: () => undefined }, 'sess-old')
  assert.deepEqual(request, { resumeSessionId: 'sess-old' })
})

test('buildResumeRequest：会话没记录 preset 时用默认预设 resolve(undefined)', async () => {
  let resolveArg = 'sentinel'
  const ctx = {
    get(name) {
      if (name === 'agentPresets') {
        return {
          async resolve(id) { resolveArg = id; return { id: 'standard' } },
          async mount() {},
        }
      }
      if (name === 'sessionPersistence') return { stat: async () => ({ header: { id: 'sess-3' } }) }
      return undefined
    },
  }
  const request = await pending.buildResumeRequest(ctx, 'sess-3')
  assert.equal(resolveArg, undefined)
  assert.equal(typeof request.setup, 'function')
})

test('buildResumeRequest：preset 解析失败返回 null（不 resume，不留下无 preset 的 agent）', async () => {
  const logs = []
  const ctx = {
    get(name) {
      if (name === 'agentPresets') {
        return {
          async resolve() { throw new Error('agent-preset/no-default') },
          async mount() {},
        }
      }
      if (name === 'sessionPersistence') return { stat: async () => ({ header: { id: 'sess-4' } }) }
      return undefined
    },
  }
  const request = await pending.buildResumeRequest(ctx, 'sess-4', (m) => logs.push(m))
  assert.equal(request, null)
  assert.ok(logs.some((m) => m.includes('preset resolve failed')))
})

test('installAutoContinue：agents.resume 收到 setup/agentOptions，工具就绪后注入续跑消息', async () => {
  pending.clearPending()
  pending.clearTaskState()
  const now = Date.now()
  fs.mkdirSync(path.dirname(pending.PENDING_FILE), { recursive: true })
  fs.writeFileSync(pending.PENDING_FILE, JSON.stringify({
    goal: '续跑任务', where: 'w', done: 'd', sessionId: 'sess-auto', attempts: 1,
    startedAt: now, expiresAt: now + 120000,
  }), 'utf8')
  const calls = []
  const toolsList = ['run_code', 'pwsh', 'read', 'write'].map((name) => ({ name }))
  const sessionAgent = {
    id: 'sess-auto',
    followup(msg) { calls.push(['followup', msg.content[0].text]) },
  }
  const service = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'low' }) },
    agentPresets: {
      resolve: async (id) => { calls.push(['resolve', id]); return { id: 'cordis' } },
      mount: async (agentCtx, id) => { calls.push(['mount', id]) },
    },
    sessionPersistence: { stat: async () => ({ header: { agentPreset: 'cordis' } }) },
    tools: { getAll: () => toolsList },
  }
  const ctx = {
    get(name) { return service[name] },
    agents: {
      get() { return undefined },
      async resume(options) { calls.push(['resume', options]); return { agent: sessionAgent } },
    },
    tools: service.tools,
    on() { return () => {} },
    loadInstallModelSelection: async () => () => {},
  }
  pending.installAutoContinue(ctx, () => {}, { tickMs: 15, resumeDelayMs: 0 })
  for (let i = 0; i < 120 && !calls.some(([n]) => n === 'followup'); i++) {
    await new Promise((r) => setTimeout(r, 15))
  }
  const resumeCall = calls.find(([n]) => n === 'resume')
  assert.ok(resumeCall, 'resume 应被调用')
  const options = resumeCall[1]
  assert.equal(options.resumeSessionId, 'sess-auto')
  assert.equal(typeof options.setup, 'function')
  assert.equal(options.agentOptions.provider, 'p')
  await options.setup({ tag: 'agentCtx' })
  assert.ok(calls.some(([n, v]) => n === 'mount' && v === 'cordis'))
  assert.deepEqual(calls.find(([n]) => n === 'resolve'), ['resolve', 'cordis'])
  const followup = calls.find(([n]) => n === 'followup')
  assert.ok(followup && followup[1].includes('续跑任务'))
  assert.equal(fs.existsSync(pending.PENDING_FILE), false, '注入后应删除 pending')
  pending.clearPending()
  pending.clearTaskState()
})

test('installAutoContinue：resume 的 await 期间被别的 tick wake 消费 pending，不报 sessionId 空值', async () => {
  pending.clearPending()
  pending.clearTaskState()
  const now = Date.now()
  fs.mkdirSync(path.dirname(pending.PENDING_FILE), { recursive: true })
  fs.writeFileSync(pending.PENDING_FILE, JSON.stringify({
    goal: '续跑任务', where: 'w', done: 'd', sessionId: 'sess-race', attempts: 1,
    startedAt: now, expiresAt: now + 120000,
  }), 'utf8')
  const logs = []
  let resumed = false
  const followups = []
  const sessionAgent = {
    id: 'sess-race',
    followup(msg) { followups.push(msg.content[0].text) },
  }
  const toolsList = ['run_code', 'pwsh', 'read', 'write'].map((name) => ({ name }))
  const service = {
    tools: { getAll: () => toolsList },
  }
  const ctx = {
    get(name) { return service[name] },
    agents: {
      get(id) { return resumed && id === 'sess-race' ? sessionAgent : undefined },
      async resume(options) {
        // 让另一个 tick 在 await 期间通过 agents.get() 拿到 agent 并 wake() 消费 pending
        resumed = true
        await new Promise((r) => setTimeout(r, 80))
        return { agent: sessionAgent }
      },
    },
    tools: service.tools,
    on() { return () => {} },
  }
  pending.installAutoContinue(ctx, (m) => logs.push(m), { tickMs: 15, resumeDelayMs: 0 })
  for (let i = 0; i < 120 && !logs.some((m) => m.includes('resumed sess-race')); i++) {
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.ok(logs.some((m) => m.includes('resumed sess-race')))
  assert.equal(logs.some((m) => m.includes('resume failed')), false, '不应把已成功 resume 误记成失败')
  assert.equal(followups.length, 1)
  assert.equal(fs.existsSync(pending.PENDING_FILE), false)
  pending.clearPending()
  pending.clearTaskState()
})
