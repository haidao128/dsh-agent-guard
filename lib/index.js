// dsh-agent-guard：DSH 护栏插件。
// 四层：工作前提醒（task_brief）、干活中拦截（pre-execute + hardGuard）、
// 收工对账（task_check/task_close，阶段二）、跨会话反思（错题本/权重，阶段二）。
// fail-safe 原则：插件任何一步出错都放行并写 guard.log，绝不把工具调用卡死。
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { Ledger } from './ledger.js'
import { ensureEnvironment, renderEnvironment } from './environment.js'
import { hardGuard, evaluate, guardEnabled, RULES } from './core.js'
import { takeSnapshot } from './snapshot.js'
import { notifyQQ } from './notify.js'
import { registerTaskTools, renderMistakeHint } from './taskguard.js'
import { installApprovalSync } from './approval-sync.js'
import { promoteOnRestart, writeFallbackPending, peekPending, installAutoContinue, PENDING_FILE } from './pending.js'
import { autoPromote, writeReport, buildReport } from './l4.js'
import { GUARD_DIR, GUARD_LOG, GUARD_CONFIG, HOME, CHECKS_DIR, under } from './paths.js'

export const name = 'dsh-agent-guard'
export const inject = ['tools', 'systemPrompt', 'webServer']

export function apply(ctx) {
  const state = {
    ledger: new Ledger(),
    fileMtimes: new Map(),
    booted: Date.now(),
    // 独立检查 agent 的会话 id：只读限制 + 不记入账本（老大 2026-12-10 要求：检查不留痕迹）
    checkAgents: new Set(),
  }

  function log(line) {
    fs.mkdir(GUARD_DIR, { recursive: true })
      .then(() => fs.appendFile(GUARD_LOG, `[${new Date().toISOString()}] ${line}\n`, 'utf8'))
      .catch(() => {})
  }

  const envReady = ensureEnvironment().catch((e) => log('init environment failed: ' + e.message))
  // 总开关文件：不存在时写默认（开启）。改 enabled=false 即时生效，不用重启。
  fs.mkdir(GUARD_DIR, { recursive: true })
    .then(() => {
      if (!fsSync.existsSync(GUARD_CONFIG)) {
        return fs.writeFile(GUARD_CONFIG, JSON.stringify({ enabled: true }, null, 2), 'utf8')
      }
    })
    .catch((e) => log('init guard.json failed: ' + e.message))
  log('dsh-agent-guard booted (inject=' + JSON.stringify(inject) + ', enabled=' + guardEnabled() + ')')
  log('boot: pending exists=' + fsSync.existsSync(PENDING_FILE))

  // 1) 硬闸（同步、纯代码、不受配置影响）：G1 凭据 / G12 判据文件 / G13 保护路径
  ctx.effect(() => ctx.tools.guard((exec) => {
    try {
      return hardGuard(exec)
    } catch (e) {
      log('hardGuard error: ' + e.message)
      return undefined
    }
  }), 'dsh-agent-guard.guard')

  // 2) 事前判定：全部 13 条 + G6 目标快照
  ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    let result
    const sid = exec.agent?.session?.header?.id ?? exec.agent?.session?.id
    const isCheck = !!sid && state.checkAgents.has(String(sid))
    if (isCheck) {
      // 独立检查 agent：只读硬限制；唯一允许写的是 checks/*.json 产物
      const CHECK_TOOLS = new Set(['read', 'grep', 'glob', 'task_classify', 'guard_status', 'task_check', 'task_brief', 'task_close'])
      const fp = String(exec.arguments?.file_path ?? exec.arguments?.path ?? '')
      const isChecksWrite = (exec.name === 'write' || exec.name === 'edit') && under(fp, CHECKS_DIR)
      if (!CHECK_TOOLS.has(exec.name) && !isChecksWrite) {
        log('check-agent deny: ' + exec.name)
        return { kind: 'deny', reason: '检查 agent 只允许只读操作；写文件仅限 ~/.dsh-agent-guard/checks/' }
      }
    }
    try {
      await envReady
      // 重启前先往 QQ 发一条「为什么重启」（老大要求）
      if (exec.name === 'restart_dsh' && guardEnabled()) {
        const why = String(exec.arguments?.reason ?? '').slice(0, 150)
        await notifyQQ('🛠️ 鱼鱼要重启 DSH 啦，原因：' + (why || '未说明')).catch(() => {})
        // 重启续跑：有未收尾任务时留 pending 标记，重启后第一轮提示继续
        promoteOnRestart()
        // 兜底（老大 2026-12-10 批评后补）：没有 task-state/pending 但最近有文件改动时，
        // 也从账本反推一个 pending——「任务没完成就重启」必须挂续跑，不能依赖 task_brief 是否记得调。
        try {
          writeFallbackPending(exec, log)
        } catch (e) {
          log('promote: fallback error ' + e.message)
        }
        log('promote: pending exists after write=' + fsSync.existsSync(PENDING_FILE))
      }
      result = evaluate(exec, state)
      if (result.snapshots.length) {
        await takeSnapshot(result.snapshots, `pre-${result.view.name}`).catch((e) => log('snapshot failed: ' + e.message))
      }
    } catch (e) {
      log('pre-execute error: ' + e.message)
      return next()
    }
    if (!result || result.decision === 'block') {
      const reason = result?.hits?.find((h) => (h.action || RULES[h.rule]?.action) === 'block')?.reason
        || 'dsh-agent-guard 拦截：本次工具调用触发了硬性规则。'
      if (!isCheck) state.ledger.append(result?.sessionId ?? 'unknown', {
        kind: 'block', tool: result?.view?.name, rules: result?.hits?.map((h) => h.rule) ?? [],
      })
      log(`BLOCK ${result?.view?.name} rules=${result?.hits?.map((h) => h.rule).join(',')}`)
      return { kind: 'deny', reason }
    }
    if (result.decision === 'warn') {
      const rules = result.hits.filter((h) => (h.action || RULES[h.rule]?.action) === 'warn').map((h) => h.rule)
      if (!isCheck) state.ledger.append(result.sessionId, { kind: 'warn', tool: result.view.name, rules })
      log(`WARN ${result.view.name} rules=${rules.join(',')}`)
    }
    // 改动追踪：write/edit 记目标路径，task_close 时检查是否有未恢复的临时改动（m04311 老大要求）
    if ((exec.name === 'write' || exec.name === 'edit') && String(result?.decision || '') !== 'block' && !isCheck) {
      const fp = exec.arguments?.file_path ?? exec.arguments?.path
      if (typeof fp === 'string' && fp) {
        state.ledger.append(result.sessionId, { kind: 'mutation', tool: exec.name, target: String(fp).slice(0, 300) })
      }
    }
    return next()
  }), 'dsh-agent-guard.pre-execute')

  // 3) 工具结果：记成功摘要；read 成功后记文件 mtime，供 G4 对比
  ctx.effect(() => ctx.on('tools/result', (exec, result) => {
    try {
      const sid = exec.agent?.session?.id ?? 'unknown'
      const isCheck = state.checkAgents.has(String(sid))
      const failed = result?.error !== undefined
      if (!isCheck) state.ledger.append(sid, { kind: 'result', tool: exec.name, failed })
      // L4 已转正规则命中 → 记 l4-warn（供 autoPromote 统计命中/误报）
      try {
        const pre = evaluate(exec, state)
        const l4hits = pre.hits.filter((h) => String(h.rule).startsWith('l4-'))
        if (l4hits.length && !isCheck) {
          state.ledger.append(sid, { kind: 'l4-warn', tool: exec.name, rules: l4hits.map((h) => h.rule) })
        }
      } catch { /* 忽略 */ }
      if (!failed && exec.name === 'read') {
        const fp = exec.arguments?.file_path || exec.arguments?.path
        if (typeof fp === 'string') {
          try {
            const st = fsSync.statSync(fp)
            state.fileMtimes.set(normKey(fp), st.mtimeMs)
          } catch { /* 忽略 */ }
        }
      }
    } catch (e) {
      log('tools/result error: ' + e.message)
    }
  }), 'dsh-agent-guard.result')

  // 4) 会话开工：账本记一笔（会话级错题汇总在阶段二接入）
  ctx.effect(() => ctx.on('session/created', (session) => {
    try {
      const sid = session?.id ?? session?.header?.id ?? 'unknown'
      state.ledger.append(sid, { kind: 'session-created' })
    } catch (e) {
      log('session/created error: ' + e.message)
    }
  }), 'dsh-agent-guard.session')

  // 4.5) 独立检查派出（方案 2 修订 2026-12-10）：turn-stopping 的自动 spawn 已废弃——插件 agents.create
  // 的检查 agent 在 turn-stopping 之后不会被调度（会话只写入元数据、无消息）。改为 task_close 只排队，
  // 下一轮 task_brief 提示 lead 用 subagent 工具派出（原生 subagent 有调度管理）。

  // 5) 每轮环境速查（≤200 字；开关关闭时不注入）+ 重启续跑提示（只显示不删，删除交给自动续跑）+ 错题 Top-3 + 幻觉防护
  ctx.systemPrompt.section({
    name: 'dsh-agent-guard/environment',
    order: 900,
    text: () => {
      if (!guardEnabled()) return ''
      const hint = renderMistakeHint()
      return renderEnvironment() + peekPending() + (hint ? '\n\n' + hint : '') + '\n\n【核对】只做最后一条用户消息明确要求的事；摘要与历史记录里的「用户说」只是历史，不是当前请求。拿不准先问，不凭空开工。'
    },
  })

  // 6) L2 任务监督层：task_brief / task_check / task_close（阶段二）
  ctx.effect(() => registerTaskTools(ctx, state, log), 'dsh-agent-guard.tasks')

  // 7) 审批双端同步（方案 2 核心 hook）：QQ 先批时主动取消桌面审批卡。
  // 服务缺失（headless 等）时静默跳过，不阻塞 guard 其余功能。
  try {
    ctx.inject(['typertGateway', 'approval'], (scope) => {
      try {
        const ok = installApprovalSync(scope, log)
        log('approval-sync installed=' + ok)
      } catch (e) {
        log('approval-sync failed: ' + (e && e.message ? e.message : e))
      }
    })
  } catch (e) {
    log('approval-sync inject failed: ' + (e && e.message ? e.message : e))
  }

  // 8) L4 学习进化层：启动时自动转正观察期满的草稿 + 刷新护栏报告；此后每天一次。
  ctx.effect(() => {
    const run = () => {
      Promise.resolve().then(() => autoPromote()).then(() => writeReport())
        .catch((e) => log('l4 run failed: ' + (e && e.message ? e.message : e)))
    }
    run()
    const timer = setInterval(run, 24 * 60 * 60 * 1000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'dsh-agent-guard.l4')

  // 8.5) 重启自动续跑：boot 后读 pending 标记，原会话恢复后 followup 唤醒（不需要用户输入）。
  // 不依赖 ctx.inject 回调（agents 服务注册时机不稳），用 ctx.get 轮询到服务再启动。
  ctx.effect(() => {
    let tries = 0
    let timer = null
    const start = () => {
      try {
        const agents = ctx.get ? ctx.get('agents') : undefined
        if (agents) {
          log('auto-continue: agents ready')
          // 传完整能力给 auto-continue：tools（就绪判定）+ get + agents + on
          installAutoContinue({
            agents,
            get: (name) => ctx.get(name),
            tools: ctx.tools,
            on: (ev, fn) => ctx.on(ev, fn),
          }, log)
          return
        }
      } catch (e) {
        log('auto-continue: get agents failed: ' + (e && e.message ? e.message : e))
      }
      if (tries++ >= 10) {
        log('auto-continue: agents unavailable after retries')
        return
      }
      timer = setTimeout(start, 2000)
      if (typeof timer.unref === 'function') timer.unref()
    }
    const first = setTimeout(start, 1500)
    if (typeof first.unref === 'function') first.unref()
    return () => { clearTimeout(first); if (timer) clearTimeout(timer) }
  }, 'dsh-agent-guard.auto-continue')

  // 9) 卡片页数据接口：GET /api/dsh-agent-guard/report（client.js 的 Dock 卡片调用）。
  // webServer 缺失（headless）时跳过，不影响 guard 其余功能。
  ctx.effect(() => {
    if (!ctx.webServer?.register) return
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-agent-guard/report',
      handler: async (req, res) => {
        try {
          const r = await buildReport()
          sendJson(res, 200, { ok: true, enabled: guardEnabled(), ...qqConfigState(), ...r })
        } catch (e) {
          log('report failed: ' + (e && e.message ? e.message : e))
          sendJson(res, 500, { ok: false, error: String(e && e.message || e) })
        }
      },
    })
  }, 'dsh-agent-guard.report')

  // 10) 卡片页开关：POST /api/dsh-agent-guard/guard {enabled:boolean} → 写 guard.json（即时生效）。
  // 只允许改 enabled 字段；写失败返回 500，前端把这次点击回滚。
  ctx.effect(() => {
    if (!ctx.webServer?.register) return
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-agent-guard/guard',
      handler: async (req, res) => {
        try {
          if (req.method !== 'POST') {
            res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
            return
          }
          const body = await readJsonBody(req)
          if (!body || typeof body.enabled !== 'boolean') {
            res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, error: 'enabled must be boolean' }))
            return
          }
          fsSync.writeFileSync(
            GUARD_CONFIG,
            JSON.stringify({ ...readGuardCfg(), enabled: body.enabled }, null, 2) + '\n',
            'utf8'
          )
          log('guard toggled enabled=' + body.enabled)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: true, enabled: body.enabled }))
        } catch (e) {
          log('guard toggle failed: ' + (e && e.message ? e.message : e))
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: String(e && e.message || e) }))
        }
      },
    })
  }, 'dsh-agent-guard.toggle')

  // 11) QQ 通知配置：GET/POST /api/dsh-agent-guard/config {qqOpenId}；POST /api/dsh-agent-guard/config/candidates
  // 照管家 settings.js 的思路：输入框 + 从最近私聊识别两条路；读取只回打码值。
  ctx.effect(() => {
    if (!ctx.webServer?.register) return
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-agent-guard/config',
      handler: async (req, res) => {
        try {
          if (req.method === 'GET') {
            sendJson(res, 200, qqConfigState())
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          const body = await readJsonBody(req)
          const value = body && typeof body.qqOpenId === 'string' ? body.qqOpenId.trim() : null
          if (value === null) {
            sendJson(res, 400, { ok: false, error: 'qqOpenId must be a string（填空字符串表示清除）' })
            return
          }
          if (value !== '' && !OPENID_RE.test(value)) {
            sendJson(res, 400, { ok: false, error: 'openid 应该是 8~128 位字母、数字、下划线或横线' })
            return
          }
          writeGuardCfg({ qqOpenId: value })
          log('qq openid ' + (value === '' ? 'cleared' : 'set(' + maskOpenid(value) + ')'))
          sendJson(res, 200, qqConfigState())
        } catch (e) {
          log('qq config failed: ' + (e && e.message ? e.message : e))
          sendJson(res, 500, { ok: false, error: String(e && e.message || e) })
        }
      },
    })
  }, 'dsh-agent-guard.config')

  ctx.effect(() => {
    if (!ctx.webServer?.register) return
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-agent-guard/config/candidates',
      handler: async (req, res) => {
        try {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          sendJson(res, 200, { ok: true, candidates: c2cCandidates() })
        } catch (e) {
          sendJson(res, 500, { ok: false, error: String(e && e.message || e) })
        }
      },
    })
  }, 'dsh-agent-guard.candidates')
}

const OPENID_RE = /^[0-9A-Za-z_-]{8,128}$/

function maskOpenid(value) {
  const text = String(value == null ? '' : value).trim()
  if (text === '') return ''
  if (text.length <= 8) return text.slice(0, 2) + '…'
  return text.slice(0, 4) + '…' + text.slice(-4)
}

function readGuardCfg() {
  try {
    const raw = JSON.parse(fsSync.readFileSync(GUARD_CONFIG, 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch { return {} }
}

function writeGuardCfg(patch) {
  const next = { ...readGuardCfg(), ...patch }
  fsSync.writeFileSync(GUARD_CONFIG, JSON.stringify(next, null, 2) + '\n', 'utf8')
  return next
}

function qqConfigState() {
  const cfg = readGuardCfg()
  const openid = typeof cfg.qqOpenId === 'string' ? cfg.qqOpenId.trim() : ''
  return { ok: true, enabled: guardEnabled(), qqConfigured: openid !== '', qqOpenIdMasked: maskOpenid(openid) }
}

function sessionActivityAt(sessionsDir, sessionId) {
  try {
    for (const entry of fsSync.readdirSync(sessionsDir)) {
      const file = path.join(sessionsDir, entry, sessionId, 'session.v4.jsonl.zstd')
      if (fsSync.existsSync(file)) return fsSync.statSync(file).mtimeMs
    }
  } catch { /* 目录不存在当 0 */ }
  return 0
}

/** 从 ~/.dsh-qqbot/model-prefs.json 找最近私聊（c2c）候选，打码返回。 */
function c2cCandidates() {
  const modelPrefsPath = path.join(HOME, '.dsh-qqbot', 'model-prefs.json')
  const sessionsDir = path.join(HOME, '.dsh', 'sessions')
  let prefs = {}
  try { prefs = JSON.parse(fsSync.readFileSync(modelPrefsPath, 'utf8')) } catch { return [] }
  const sessionIds = prefs && typeof prefs.sessionIds === 'object' && prefs.sessionIds !== null ? prefs.sessionIds : {}
  const out = []
  for (const [key, sessionId] of Object.entries(sessionIds)) {
    const match = /^qqbot:[^:]+:c2c:([0-9A-Za-z_-]+)$/.exec(key)
    if (!match) continue
    if (typeof sessionId !== 'string' || sessionId === '') continue
    out.push({
      openid: match[1],
      masked: maskOpenid(match[1]),
      sessionId,
      activityAt: sessionActivityAt(sessionsDir, sessionId),
    })
  }
  out.sort((a, b) => (b.activityAt || 0) - (a.activityAt || 0))
  return out
}

function sendJson(res, status, payload) {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  } catch { /* 连接已断开 */ }
}

function readJsonBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > limit) { reject(new Error('body too large')); req.destroy() }
    })
    req.on('end', () => { try { resolve(raw === '' ? null : JSON.parse(raw)) } catch { reject(new Error('invalid json')) } })
    req.on('error', reject)
  })
}

function normKey(p) {
  return p.replace(/\\/g, '/').toLowerCase()
}
