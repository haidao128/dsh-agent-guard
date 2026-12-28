// dsh-agent-guard（v9.3）：DSH 护栏插件。
// 四层：工作前提醒（task_brief）、干活中拦截（hardGuard + pre-execute）、
// 收工对账（task_check/task_close）、跨会话反思（错题本/权重/L4 人工确认）。
// fail-safe 原则：硬闸失败按 fail-closed 拦截；规则引擎失败放行并记账，绝不把工具调用卡死。
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Ledger } from './ledger.js'
import { ensureEnvironment, renderEnvironment, envHintsFor } from './environment.js'
import { hardGuard, evaluate, guardEnabled, sessionIdOf } from './core.js'
import { takeSnapshot, snapshotBatchKey, SNAPSHOT_BATCH_VERSION } from './snapshot.js'
import { notifyQQ } from './notify.js'
import { registerTaskTools, getMistakeHintItems } from './taskguard.js'
import { promoteOnRestart, writeFallbackPending, peekPending, installAutoContinue, PENDING_FILE, readTaskState, updateTaskRoundProfile, taskBriefGate, looksComplexExec, looksLikeShellWriteExec, isNewGuardProcess, TASK_BRIEF_GATE_TOOLS, SHELL_TOOL_NAMES, TASK_UNBRIEFED_WRITE_LIMIT, TASK_CHECK_OVERDUE_MS, TASK_CLOSE_OVERDUE_MS } from './pending.js'
import { autoPromote, writeReport, buildReport, confirmDraft, rejectDraft, setDraftDestination, rollbackL4Change } from './l4.js'
import { GUARD_DIR, LEDGER_DIR, GUARD_LOG, GUARD_CONFIG, HOME, CHECKS_DIR, under, normPath } from './paths.js'
import { BUILTIN_BY_ID, loadRulesConfig, saveRulesConfig, validateRulesConfig, detectEnvPacks, shadowRuleIds, readGuardSettings } from './rules.js'
import { listExemptions, createExemption, cancelAutoExemptions, autoCoolDecision, AUTO_COOL_WINDOW_MS } from './exemptions.js'
import { composeInjection } from './composer.js'
import { profileHints, classifyProfiles, updateProfileState } from './profiles.js'
import { scheduleAggregateRefresh, refreshAggregatesNow } from './aggregate.js'
import { decideWarnThrottle } from './throttle.js'
import { buildFeatureSummary } from './replay.js'
import { evaluateCustomRules, validateCustomRules } from './custom-rules.js'
import { checkPostResult, formatPostFinding } from './postcheck.js'
import { envProbeStatus, runEnvProbe, takeEnvProbeMessages, PROBE_INTERVAL_MS } from './env-probe.js'
import { internalAppendFile, internalWriteFile, internalWriteFileSync, setInternalCapabilityAuditSink } from './internal-capability.js'
import {
  loadAutonomyConfig, runAutonomyCycle, rollbackChange, dropPolicyForHumanOverride,
  peekNotices, markNoticeShown, dropNotice, formatNotice, loadAutonomyState, recentChangeSummary, pickPrimaryRuleId,
} from './autonomy.js'

export const name = 'dsh-agent-guard'
export const inject = ['tools', 'systemPrompt', 'webServer', 'agents']

function ownerOnly(handler) {
  return async (req, res, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      try { ownerDenySink?.({ method: String(req?.method || '?'), route: String(req?.path || req?.url || '').split('?')[0], peerKind: String(peer?.principal?.kind || 'none') }) } catch { /* 审计失败不影响拒绝 */ }
      sendJson(res, 403, { ok: false, error: '仅人类可操作（owner 控制面）' })
      return
    }
    return handler(req, res, peer)
  }
}
let ownerDenySink = null

export function apply(ctx) {
  const state = {
    ledger: new Ledger(LEDGER_DIR, {
      onAppend: () => scheduleAggregateRefresh(),
      beforePrune: ({ now } = {}) => refreshAggregatesNow({ now }),
    }),
    fileMtimes: new Map(),
    writtenFiles: new Set(),
    fileReads: new Map(),
    fileWriters: new Map(),
    createdFiles: new Map(),
    booted: Date.now(),
    // 独立检查 agent 的会话 id：只读限制 + 不记入账本（老大 2026-12-10 要求：检查不留痕迹）
    checkAgents: new Set(),
    currentSid: '',
    warnLastShown: new Map(),
    warnHints: [],
    lastRuleErrors: '',
    // v4.1：调用关联（pre-execute → tools/result）与最近命中（task_close verify 映射弱证据）
    pendingCalls: new Map(),
    lastHitsBySid: new Map(),
    noticeAttempts: new Map(),
    // v4.1 自动冷却信号：命中时刻 / 失败 / 纠正（key = sid:rule）
    autoHitTimes: new Map(),
    autoFailureAt: new Map(),
    autoCorrectionAt: new Map(),
    postCheckHints: [],
    postCheckSeen: new Set(),
    // 0.7.7：任务卡漏判与「无卡写操作」计数（按会话）
    taskMissNoted: new Map(),
    unbriefedWrites: new Map(),
  }

  function log(line) {
    fs.mkdir(GUARD_DIR, { recursive: true })
      .then(() => internalAppendFile('log', GUARD_LOG, `[${new Date().toISOString()}] ${line}\n`, 'utf8'))
      .catch(() => {})
  }
  ownerDenySink = (info) => log(`control-denied: ${info.method} ${info.route} peer=${info.peerKind}`)
  setInternalCapabilityAuditSink((e) => {
    if (!e.ok) log(`internal-capability denied: ${e.moduleId} ${e.op} ${path.basename(e.file)} (${e.reason})`)
    else if (e.moduleId === 'control-plane' || e.moduleId === 'rules-control') log(`internal-write: ${e.moduleId} ${e.op} ${path.basename(e.file)}`)
  })

  function hitPairs(hits) {
    return (hits || []).map((h) => ({
      ruleId: h.rule,
      action: h.action,
      severityNum: h.severityNum ?? BUILTIN_BY_ID[h.rule]?.severityNum ?? 2,
      severity: h.severity || BUILTIN_BY_ID[h.rule]?.severity || '',
      title: h.title || BUILTIN_BY_ID[h.rule]?.title || '',
    }))
  }

  function rememberHits(sidStr, callId, hits) {
    const list = state.lastHitsBySid.get(sidStr) || []
    for (const h of hits || []) {
      list.push({ callId, ruleId: h.rule, action: h.action, t: Date.now(), labeled: false })
    }
    state.lastHitsBySid.set(sidStr, list.slice(-80))
  }

  /** 0.7.7：记一条任务卡漏判（同一会话同一类型只记一次；task_brief/task_check 可清掉）。 */
  function noteTaskMiss(sidStr, type, extra = {}) {
    const key = String(sidStr)
    let set = state.taskMissNoted.get(key)
    if (!set) {
      set = new Set()
      state.taskMissNoted.set(key, set)
    }
    if (set.has(type)) return false
    set.add(type)
    try {
      state.ledger.append(key, { kind: 'task-miss', type, ...extra })
    } catch { /* 记账失败不影响主流程 */ }
    log('task-miss ' + type + ' sid=' + key)
    return true
  }

  /** 0.7.7：扫描当前会话的任务卡是否该 task_check 却没 check、该 task_close 却没收尾。 */
  function sweepTaskMisses(sidStr) {
    try {
      const ts = readTaskState()
      if (!ts || !ts.goal) return
      if (sidStr && ts.sessionId && String(ts.sessionId) !== String(sidStr)) return
      const now = Date.now()
      const started = Number(ts.startedAt) || now
      const lastCheck = Number(ts.lastCheckAt) || started
      if (now - lastCheck > TASK_CHECK_OVERDUE_MS) {
        noteTaskMiss(sidStr, 'MISSING_TASK_CHECK', { goal: String(ts.goal).slice(0, 120), ageMs: now - started })
      }
      if (now - started > TASK_CLOSE_OVERDUE_MS) {
        noteTaskMiss(sidStr, 'MISSING_TASK_CLOSE', { goal: String(ts.goal).slice(0, 120), ageMs: now - started })
      }
    } catch { /* ignore */ }
  }

  let initialConfig = { config: {}, errors: [] }
  try { initialConfig = loadRulesConfig() } catch { /* ignore */ }
  let initialPacks = {}
  try { initialPacks = detectEnvPacks(initialConfig.config) } catch { /* ignore */ }
  const envReady = ensureEnvironment(initialPacks).catch((e) => log('init environment failed: ' + e.message))
  // v4.3 P1：环境探测状态机定时推进（连续成功两轮自动启用；失败自动暂停）。
  ctx.effect(() => {
    try { runEnvProbe({ force: true }) } catch { /* ignore */ }
    const timer = setInterval(() => { try { runEnvProbe() } catch { /* ignore */ } }, PROBE_INTERVAL_MS)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'dsh-agent-guard.env-probe')
  // 总开关文件：不存在时写默认（开启）。改 enabled=false 即时生效，不用重启。
  fs.mkdir(GUARD_DIR, { recursive: true })
    .then(() => {
      if (!fsSync.existsSync(GUARD_CONFIG)) {
        return internalWriteFile('control-plane', GUARD_CONFIG, JSON.stringify({ enabled: true, rulesMode: 'v9' }, null, 2), 'utf8')
      }
    })
    .catch((e) => log('init guard.json failed: ' + e.message))
  log('dsh-agent-guard booted (inject=' + JSON.stringify(inject) + ', enabled=' + guardEnabled() + ', rulesMode=' + readGuardSettings().rulesMode + ')')
  log('boot: pending exists=' + fsSync.existsSync(PENDING_FILE))

  // 0.7.7：任意重启（不只是 restart_dsh 工具）也自动续跑——用 guard 进程自己的起点判新进程。
  try {
    if (isNewGuardProcess()) {
      const unfinished = readTaskState()
      if (unfinished && unfinished.goal && !fsSync.existsSync(PENDING_FILE)) {
        const ok = promoteOnRestart()
        if (ok) log('auto-continue: new guard process promoted unfinished task → pending written')
      }
    }
  } catch (e) {
    log('boot promote failed: ' + (e && e.message ? e.message : e))
  }

  // 1) 硬闸（同步、纯代码、判定逻辑/判据写死，不受 rules.json 覆盖）：G1 凭据 / G12 判据文件 / G13 保护路径
  //    fail-safe：硬闸判错按 fail-closed 拦截（v9.3），并写 guard.log。
  ctx.effect(() => ctx.tools.guard((exec) => {
    try {
      return hardGuard(exec)
    } catch (e) {
      log('hardGuard error: ' + e.message)
      return { rule: 'HARD-GUARD-ERROR', reason: 'dsh-agent-guard 硬闸内部错误，已按 fail-closed 拦截本次调用；请查看 guard.log。' }
    }
  }), 'dsh-agent-guard.guard')

  // 2) 事前判定：规则集 + G6 目标快照 + 豁免/节流/shadow 记账
  ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    let result
    const sid = sessionIdOf(exec)
    const sidStr = String(sid)
    // 优先使用宿主给的真实工具调用 ID，账本可与会话 tool/call 精确关联；缺失时退回随机 UUID。
    const callId = String(exec.callId || crypto.randomUUID())
    let checkMs = 0
    const isCheck = !!sid && state.checkAgents.has(sidStr)
    if (!isCheck) state.currentSid = sidStr
    let featureSummary = null
    let taskProfileNow = 'general'
    let snapshotTaskId = 'untasked'
    let createdPath = null
    let workspaceNow = process.cwd()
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
    // 0.7.7 开工硬闸：只拦「看起来复杂」的无卡写操作（轻量任务/聊天放行）；每次拦自动记 task-miss。
    if (!isCheck && guardEnabled()) {
      let shellWrite = false
      try { shellWrite = !!(exec && SHELL_TOOL_NAMES.has(exec.name) && looksLikeShellWriteExec(exec)) } catch { /* ignore */ }
      const tracked = TASK_BRIEF_GATE_TOOLS.has(exec.name) || shellWrite
      let gateReason = null
      let prevUnbriefed = 0
      if (tracked) {
        sweepTaskMisses(sidStr)
        prevUnbriefed = state.unbriefedWrites.get(sidStr) || 0
        let complex = false
        try {
          complex = looksComplexExec(exec)
        } catch { complex = true /* 0.7.8：判定失败对写操作按 fail-closed 处理 */ }
        gateReason = taskBriefGate(exec.name, sidStr, { complex: complex || prevUnbriefed >= TASK_UNBRIEFED_WRITE_LIMIT, shellWrite })
      }
      if (gateReason) {
        state.ledger.append(sidStr, { kind: 'block', tool: exec.name, rules: ['TASK_BRIEF'], hits: [{ ruleId: 'TASK_BRIEF', action: 'block' }], callId, phase: 'pre', reason: 'MISSING_TASK_BRIEF' })
        noteTaskMiss(sidStr, 'MISSING_TASK_BRIEF', { tool: exec.name })
        log('BLOCK ' + exec.name + ' rules=TASK_BRIEF reason=MISSING_TASK_BRIEF')
        return { kind: 'deny', reason: gateReason }
      }
      if (tracked) {
        const tsNow = readTaskState()
        if (tsNow && tsNow.goal && (!tsNow.sessionId || String(tsNow.sessionId) === String(sidStr))) {
          state.unbriefedWrites.delete(sidStr)
        } else {
          state.unbriefedWrites.set(sidStr, prevUnbriefed + 1)
        }
      }
    }
    try {
      await envReady
      if (!isCheck) sweepTaskMisses(sidStr)
      // 重启前先往 QQ 发一条「为什么重启」（老大要求）
      if (exec.name === 'restart_dsh' && guardEnabled()) {
        const why = String(exec.arguments?.reason ?? '').slice(0, 150)
        await notifyQQ('🛠️ 鱼鱼要重启 DSH 啦，原因：' + (why || '未说明')).catch(() => {})
        // 重启续跑：有未收尾任务时留 pending 标记，重启后第一轮提示继续
        promoteOnRestart()
        // 兜底：没有 task-state/pending 但最近有文件改动时，从账本反推一个 pending
        try {
          writeFallbackPending(exec, log)
        } catch (e) {
          log('promote: fallback error ' + e.message)
        }
        log('promote: pending exists after write=' + fsSync.existsSync(PENDING_FILE))
      }
      // 只用 guard 自身判定耗时，不能把重启前的 QQ 通知/续跑准备算进复杂度与保守模式门
      const callStart = process.hrtime.bigint()
      const workspace = exec.agent?.session?.header?.cwd || process.cwd()
      workspaceNow = workspace
      result = evaluate(exec, { ...state, workspace })
      try {
        const bulkLimit = Number(loadRulesConfig().config?.thresholds?.bulkChangeCount) || 5
        featureSummary = buildFeatureSummary(result.view, { workspace, bulkLimit })
        const ts = readTaskState()
        taskProfileNow = ts?.profileState?.primary || 'general'
        if (ts?.goal) snapshotTaskId = crypto.createHash('sha1').update([ts.sessionId || '', ts.goal || '', ts.where || '', ts.done || ''].join('\n')).digest('hex').slice(0, 16)
      } catch { /* 特征摘要/画像缺失不阻断判定 */ }
      checkMs = Number(process.hrtime.bigint() - callStart) / 1e6
      // 规则配置错误：只记日志一次，不反复刷屏
      if (result.ruleErrors && result.ruleErrors.length) {
        const sig = result.ruleErrors.join(' | ')
        if (sig !== state.lastRuleErrors) {
          state.lastRuleErrors = sig
          log('rules.json warnings: ' + sig)
        }
      } else if (state.lastRuleErrors) {
        state.lastRuleErrors = ''
      }
      if (result.snapshots.length) {
        try {
          const batchKey = snapshotBatchKey({ sessionId: sidStr, taskId: snapshotTaskId, targets: result.snapshots, version: SNAPSHOT_BATCH_VERSION })
          const snap = await takeSnapshot(result.snapshots, `pre-${result.view.name}`, { important: Boolean(result.snapshotImportant), batchKey })
          if (snap.reused) log('snapshot reused: ' + path.basename(snap.dir || ''))
          if (snap.failures && snap.failures.length) {
            log('snapshot failures: ' + snap.failures.map((f) => `${f.target}:${f.reason}`).join('; ').slice(0, 400))
            // G6 快照失败（事务性阻止）：目标存在但没备成 → 本次改/删不执行
            if (!isCheck) {
              state.ledger.append(sidStr, { kind: 'block', tool: result.view.name, rules: ['G6'], hits: [{ ruleId: 'G6', action: 'block' }], snapshotFailed: true, callId, phase: 'pre', checkMs, taskProfile: taskProfileNow, featureSummary })
              rememberHits(sidStr, callId, [{ rule: 'G6', action: 'block' }])
            }
            log('BLOCK G6 snapshot failed')
            return { kind: 'deny', reason: 'dsh-agent-guard G6：目标快照失败（' + snap.failures[0].reason + '），本次操作已阻止；先检查磁盘空间/权限再重试。' }
          }
        } catch (e) {
          log('snapshot failed: ' + e.message)
          if (!isCheck) {
            state.ledger.append(sidStr, { kind: 'block', tool: result.view.name, rules: ['G6'], hits: [{ ruleId: 'G6', action: 'block' }], snapshotFailed: true, callId, phase: 'pre', checkMs, taskProfile: taskProfileNow, featureSummary })
            rememberHits(sidStr, callId, [{ rule: 'G6', action: 'block' }])
          }
          return { kind: 'deny', reason: 'dsh-agent-guard G6：目标快照失败（' + e.message + '），本次操作已阻止。' }
        }
      }
    } catch (e) {
      log('pre-execute error: ' + e.message)
      if (!isCheck) state.ledger.append(sidStr, { kind: 'rule-error', tool: exec.name, error: String(e.message || e).slice(0, 200) })
      let isWriteLike = TASK_BRIEF_GATE_TOOLS.has(exec.name)
      if (!isWriteLike) {
        try { isWriteLike = !!(exec && SHELL_TOOL_NAMES.has(exec.name) && looksLikeShellWriteExec(exec)) } catch { /* ignore */ }
      }
      if (!isCheck && guardEnabled() && isWriteLike) {
        log('FAIL-CLOSED ' + exec.name + ' after pre-execute error')
        return { kind: 'deny', reason: 'dsh-agent-guard 事前检查内部错误（' + String(e && e.message ? e.message : e).slice(0, 80) + '），已对写操作按 fail-closed 拒绝；只读操作可重试。急用可临时把 ~/.dsh-agent-guard/guard.json 的 enabled 设为 false（总开关保留放行）。' }
      }
      return next()
    }
    if (!result) return next()

    // 豁免：非 block 的命中命中人类/自动冷却豁免 → 记账不提示；硬闸 block 不受影响
    const exempted = new Set()
    try {
      for (const e of listExemptions()) {
        if (e.sessionId === '*' || e.sessionId === sidStr) exempted.add(e.ruleId)
      }
    } catch { /* ignore */ }
    const allHits = result.hits || []
    let activeHits = allHits.filter((h) => h.action === 'block' || !exempted.has(h.rule))
    // v4.1 自动冷却：同一规则 10 分钟内 ≥3 次（非 block）且窗口内无失败/纠正信号 → 自动会话级免打扰（≤24h）
    if (!isCheck) {
      const nowCool = Date.now()
      let autoEnabled = false
      try { autoEnabled = loadAutonomyConfig().enabled === true } catch { /* ignore */ }
      const cooledNow = []
      for (const h of activeHits) {
        // 只对 warn（提醒型）做自动冷却；shadow 只记账、block 硬闸不参与，避免把 shadow 命中变成 exemption-hit 丢统计
        if (h.action !== 'warn') continue
        const key = sidStr + ':' + h.rule
        const arr = (state.autoHitTimes.get(key) || []).filter((t) => nowCool - t <= AUTO_COOL_WINDOW_MS)
        arr.push(nowCool)
        state.autoHitTimes.set(key, arr.slice(-20))
        const dec = autoCoolDecision({
          hitTimes: arr,
          lastFailureAt: state.autoFailureAt.get(key) || 0,
          lastCorrectionAt: state.autoCorrectionAt.get(key) || 0,
          now: nowCool,
        })
        if (dec.ok && !exempted.has(h.rule)) {
          try {
            const coolReason = `自动冷却：10 分钟内 ${dec.hits} 次命中，无失败/纠正信号`
            if (autoEnabled) {
              const item = createExemption({
                ruleId: h.rule, sessionId: sidStr, by: 'auto', now: nowCool, reason: coolReason,
              })
              exempted.add(h.rule)
              cooledNow.push(h.rule)
              state.ledger.append(sidStr, { kind: 'exemption-auto', rules: [h.rule], hits: dec.hits, expiresAt: item.expiresAt, ttlMs: item.expiresAt - nowCool })
              state.ledger.append(sidStr, { kind: 'auto-decision', applied: true, dryRun: false, type: 'auto-cool', ruleId: h.rule, fromAction: 'warn', toAction: 'exempt', reason: coolReason, evidence: { hits: dec.hits, ttlMs: item.expiresAt - nowCool } })
            } else {
              state.ledger.append(sidStr, { kind: 'auto-decision', applied: false, dryRun: true, type: 'auto-cool', ruleId: h.rule, fromAction: 'warn', toAction: 'exempt', reason: coolReason, evidence: { hits: dec.hits } })
            }
          } catch (e) { log('auto cool failed: ' + e.message) }
        }
      }
      if (cooledNow.length) log('AUTO-COOL ' + [...new Set(cooledNow)].join(','))
    }
    activeHits = allHits.filter((h) => h.action === 'block' || !exempted.has(h.rule))
    const exemptedHits = allHits.filter((h) => h.action !== 'block' && exempted.has(h.rule))
    if (!isCheck) rememberHits(sidStr, callId, activeHits)
    if (exemptedHits.length && !isCheck) {
      state.ledger.append(sidStr, { kind: 'exemption-hit', tool: result.view.name, rules: exemptedHits.map((h) => h.rule), suppressed: true })
    }

    if (activeHits.some((h) => h.action === 'block')) {
      const blockHit = activeHits.find((h) => h.action === 'block')
      const reason = blockHit?.reason || 'dsh-agent-guard 拦截：本次工具调用触发了硬性规则。'
      if (!isCheck) {
        const blockHits = activeHits.filter((h) => h.action === 'block')
        state.ledger.append(sidStr, { kind: 'block', tool: result.view.name, rules: blockHits.map((h) => h.rule), hits: hitPairs(blockHits), callId, phase: 'pre', checkMs, taskProfile: taskProfileNow, featureSummary })
      }
      log(`BLOCK ${result.view.name} rules=${activeHits.filter((h) => h.action === 'block').map((h) => h.rule).join(',')}`)
      return { kind: 'deny', reason }
    }

    // v4.3 P0：warn 展示层分级节流（high 即时 / medium 规则×目标类别一次 / low 进收尾聚合）；
    // 无论展示与否，命中都写账本（warn / warn-suppressed），AOI 与效果指标照常可算。
    const warnHits = activeHits.filter((h) => h.action === 'warn')
    if (warnHits.length) {
      const throttleMs = Number(loadRulesConfig().config?.thresholds?.warnThrottleMs)
      const throttle = Number.isFinite(throttleMs) && throttleMs >= 0 ? throttleMs : 10 * 60 * 1000
      const now = Date.now()
      const decided = decideWarnThrottle(warnHits, {
        map: state.warnLastShown, sid: sidStr, now, throttleMs: throttle, view: result.view, workspace: workspaceNow,
      })
      const shown = decided.shown
      const suppressed = decided.suppressed
      if (!isCheck) {
        for (const h of shown) {
          const text = `${h.rule} ${h.title}`
          if (!state.warnHints.includes(text)) state.warnHints.push(text)
          if (state.warnHints.length > 5) state.warnHints = state.warnHints.slice(-5)
        }
      }
      if (!isCheck) {
        if (shown.length) state.ledger.append(sidStr, { kind: 'warn', tool: result.view.name, rules: shown.map((h) => h.rule), hits: hitPairs(shown), callId, phase: 'pre', checkMs, taskProfile: taskProfileNow, featureSummary })
        if (suppressed.length) {
          state.ledger.append(sidStr, {
            kind: 'warn-suppressed', tool: result.view.name, rules: suppressed.map((h) => h.rule),
            hits: hitPairs(suppressed).map((p, i) => ({
              ...p, targetClass: suppressed[i].targetClass || '', suppressReason: suppressed[i].suppressReason || '',
            })),
            callId, phase: 'pre', checkMs, taskProfile: taskProfileNow, featureSummary,
          })
        }
      }
      if (shown.length) log(`WARN ${result.view.name} rules=${shown.map((h) => h.rule).join(',')}`)
      if (suppressed.length) log(`WARN-SUPPRESSED ${result.view.name} rules=${suppressed.map((h) => h.rule).join(',')}`)
    }

    // shadow：只记录不提示、不拦截
    const shadowHits = activeHits.filter((h) => h.action === 'shadow')
    if (shadowHits.length && !isCheck) {
      state.ledger.append(sidStr, {
        kind: 'shadow-hit', tool: result.view.name, rules: shadowHits.map((h) => h.rule), hits: hitPairs(shadowHits), mode: 'shadow', callId, phase: 'pre', checkMs, taskProfile: taskProfileNow, featureSummary,
      })
      log(`SHADOW ${result.view.name} rules=${shadowHits.map((h) => h.rule).join(',')}`)
    }

    // 改动追踪：write/edit 记目标路径，task_close 时检查是否有未恢复的临时改动（m04311 老大要求）
    if ((exec.name === 'write' || exec.name === 'edit') && !isCheck) {
      const fp = exec.arguments?.file_path ?? exec.arguments?.path
      if (typeof fp === 'string' && fp) {
        if (exec.name === 'write' && !fsSync.existsSync(fp)) createdPath = fp
        const k = normPath(fp)
        state.writtenFiles.add(k)
        state.ledger.append(sidStr, { kind: 'mutation', tool: exec.name, target: String(fp).slice(0, 300), callId, taskProfile: taskProfileNow, featureSummary })
      }
    }
    if (!isCheck) {
      const q = state.pendingCalls.get(sidStr) || []
      q.push({ callId, tool: exec.name, hits: hitPairs(activeHits), t: Date.now(), featureSummary, taskProfile: taskProfileNow, createdPath })
      if (q.length > 30) q.shift()
      state.pendingCalls.set(sidStr, q)
    }
    return next()
  }), 'dsh-agent-guard.pre-execute')

  // 3) 工具结果：记成功摘要；read 成功后记文件 mtime，供 G4 对比
  ctx.effect(() => ctx.on('tools/result', (exec, result) => {
    try {
      const sid = sessionIdOf(exec)
      const sidStr = String(sid)
      const isCheck = state.checkAgents.has(sidStr)
      const failed = result?.error !== undefined
      const q = state.pendingCalls.get(sidStr) || []
      const resultCallId = exec.callId ? String(exec.callId) : ''
      let idx = resultCallId ? q.findIndex((c) => c.callId === resultCallId) : -1
      if (idx < 0) idx = q.findIndex((c) => c.tool === exec.name)
      if (idx < 0) idx = q.length ? 0 : -1
      const call = idx >= 0 ? q.splice(idx, 1)[0] : null
      const callId = call?.callId || resultCallId || crypto.randomUUID()
      if (!isCheck) state.ledger.append(sidStr, { kind: 'result', tool: exec.name, failed, callId, taskProfile: call?.taskProfile || 'general', featureSummary: call?.featureSummary || null })
      // 调用关联归因：结果失败 → 弱怀疑 suspected_tp（不算 confirmed）；成功保持 unknown
      if (call && call.hits.length && failed && !isCheck) {
        const primary = pickPrimaryRuleId(call.hits)
        const pHit = call.hits.find((h) => h.ruleId === primary)
        if (pHit) state.ledger.append(sidStr, { kind: 'outcome', callId, ruleId: pHit.ruleId, action: pHit.action, phase: 'result', label: 'suspected_tp', source: 'tool-result', evidenceRef: callId })
        // v4.1 自动冷却：窗口内出现失败信号 → 自动摘掉该会话的这些规则自动豁免（手工豁免不动）
        const failAt = Date.now()
        for (const h of call.hits) state.autoFailureAt.set(sidStr + ':' + h.ruleId, failAt)
        try {
          const removed = cancelAutoExemptions({ sessionId: sidStr, ruleIds: call.hits.map((h) => h.ruleId), now: failAt, reason: 'tool-failure' })
          if (removed.length) state.ledger.append(sidStr, { kind: 'exemption-cancel', rules: removed.map((r) => r.ruleId), reason: 'tool-failure', callId })
        } catch (e) { log('auto cool cancel failed: ' + e.message) }
      }
      // L4 规则命中（warn/block；shadow 已在 pre-execute 记 shadow-hit）→ 记 l4-warn（供统计命中/误报）
      if (call && !isCheck) {
        const l4hits = call.hits.filter((h) => String(h.ruleId).startsWith('l4-') && h.action !== 'shadow')
        if (l4hits.length) state.ledger.append(sidStr, { kind: 'l4-warn', tool: exec.name, rules: l4hits.map((h) => h.ruleId), callId, taskProfile: call?.taskProfile || 'general', featureSummary: call?.featureSummary || null })
      }
      if (!failed && exec.name === 'read') {
        const fp = exec.arguments?.file_path || exec.arguments?.path
        if (typeof fp === 'string') {
          try {
            const st = fsSync.statSync(fp)
            const key = normPath(fp)
            state.fileMtimes.set(key, st.mtimeMs)
            const reads = state.fileReads.get(sidStr) || new Map()
            reads.set(key, st.mtimeMs)
            state.fileReads.set(sidStr, reads)
          } catch { /* 忽略 */ }
        }
      }
      if (!failed && (exec.name === 'write' || exec.name === 'edit')) {
        const fp = exec.arguments?.file_path || exec.arguments?.path
        if (typeof fp === 'string' && fp) {
          try {
            const st = fsSync.statSync(fp)
            const key = normPath(fp)
            state.fileWriters.set(key, { sid: sidStr, mtimeMs: st.mtimeMs, at: Date.now() })
            const reads = state.fileReads.get(sidStr) || new Map()
            reads.set(key, st.mtimeMs)
            state.fileReads.set(sidStr, reads)
            if (call?.createdPath && normPath(call.createdPath) === key) state.createdFiles.set(key, sidStr)
          } catch { /* 忽略 */ }
        }
      }
      // v4.3 P1：后置检查（只提示不拦截）——失败退出码/写后读回/临时残留。
      if (!isCheck) {
        try {
          const findings = checkPostResult(exec, result, { workspace: exec.agent?.session?.header?.cwd || process.cwd() })
          for (const f of findings) {
            const tgt = f.target || ''
            const key = `${f.kind}:${f.ruleId}:${tgt}`
            state.ledger.append(sidStr, { kind: 'post-check', tool: exec.name, callId, ...f })
            if (!state.postCheckSeen.has(key)) {
              state.postCheckSeen.add(key)
              if (state.postCheckSeen.size > 200) {
                const first = state.postCheckSeen.values().next().value
                state.postCheckSeen.delete(first)
              }
              state.postCheckHints.push(formatPostFinding(f))
              if (state.postCheckHints.length > 5) state.postCheckHints = state.postCheckHints.slice(-5)
            }
          }
        } catch (e) { log('post-check failed: ' + e.message) }
      }
      // v4.3 P0：每轮（每次工具结果后）重评画像候选。任务中途不覆盖 task_brief 确认的画像：
      // 结果只写入 roundProfileState（滞回 ≥2 轮；低置信候选并集只供提示），画像变更单独写事件。
      if (!isCheck) {
        try {
          const ts = readTaskState()
          if (ts && ts.goal) {
            const a = exec.arguments || {}
            const toolBits = []
            for (const k of ['file_path', 'filePath', 'file', 'path', 'command', 'cmd', 'reason', 'content', 'new_string']) {
              if (typeof a[k] === 'string' && a[k]) toolBits.push(a[k].slice(0, 1200))
            }
            const cls = classifyProfiles(
              [ts.goal, ts.where, ts.done].filter(Boolean).join(' ') + ' ' + [exec.name, ...toolBits].join(' '),
              '', '',
            )
            const prevRound = ts.roundProfileState || null
            const upd = updateProfileState(prevRound, cls, { now: Date.now(), source: 'host-round' })
            const nextRound = {
              ...upd.state,
              candidates: Array.isArray(cls.candidates) ? cls.candidates.slice(0, 3) : [],
              lowConfidence: Boolean(cls.lowConfidence),
            }
            updateTaskRoundProfile(nextRound)
            const prevKey = prevRound ? JSON.stringify([prevRound.primary ?? null, prevRound.secondary || []]) : ''
            const nextKey = JSON.stringify([nextRound.primary ?? null, nextRound.secondary || []])
            if (prevKey !== nextKey && upd.reason !== 'none') {
              state.ledger.append(sidStr, {
                kind: 'profile-change', source: 'host-round', reason: upd.reason,
                from: prevRound ? { primary: prevRound.primary || null, secondary: prevRound.secondary || [] } : null,
                to: { primary: nextRound.primary || null, secondary: nextRound.secondary || [] },
                callId, taskProfile: call?.taskProfile || taskProfileNow, featureSummary: call?.featureSummary || null,
              })
            }
          }
        } catch (e) {
          log('profile round failed: ' + e.message)
        }
      }
    } catch (e) {
      log('tools/result error: ' + e.message)
    }
  }), 'dsh-agent-guard.result')

  // 4) 会话开工：账本记一笔
  ctx.effect(() => ctx.on('session/created', (session) => {
    try {
      const sid = session?.id ?? session?.header?.id ?? 'unknown'
      state.currentSid = String(sid)
      state.ledger.append(sid, { kind: 'session-created' })
    } catch (e) {
      log('session/created error: ' + e.message)
    }
  }), 'dsh-agent-guard.session')

  // 4.5) 独立检查派出：turn-stopping 的自动 spawn 已废弃；task_close 只排队，
  // 下一轮 task_brief 提示 lead 用 subagent 工具派出（原生 subagent 有调度管理）。

  // 5) 每轮系统提示（统一 Prompt Composer，总上限 = v8 实测基线 +10%）：
  //    环境速查 + 画像速查 + 一次性提醒 + 错题 Top-3 + 重启续跑提示（不计入总上限）+ 固定安全句（不可裁）
  ctx.systemPrompt.section({
    name: 'dsh-agent-guard/environment',
    order: 900,
    text: () => {
      if (!guardEnabled()) return ''
      try {
        const ts = readTaskState()
        const profileState = ts?.profileState || null
        const roundState = ts?.roundProfileState || null
        const { config } = loadRulesConfig()
        const envPacks = detectEnvPacks(config)
        const hints = []
        const push = (arr) => { for (const h of arr || []) if (h && !hints.includes(h)) hints.push(h) }
        // v4.3 P0：task_brief 确认的画像为主；每轮重评的副标签/低置信候选只补充提示，不覆盖主画像。
        const hintProfile = {
          primary: profileState?.primary || roundState?.primary || null,
          secondary: [
            ...(Array.isArray(profileState?.secondary) ? profileState.secondary : []),
            ...(Array.isArray(roundState?.secondary) ? roundState.secondary : []),
            ...(roundState?.lowConfidence && Array.isArray(roundState?.candidates) ? roundState.candidates.filter((c) => c && c !== 'chat') : []),
          ],
        }
        push(profileHints(hintProfile, 3))
        push(envHintsFor(profileState, envPacks).slice(0, 2))
        try { push(takeEnvProbeMessages()) } catch { /* ignore */ }
        if (state.postCheckHints.length) {
          for (const t of state.postCheckHints.slice(0, 3)) push(t)
          state.postCheckHints = []
        }
        if (state.warnHints.length) {
          for (const w of state.warnHints.slice(0, 2)) push('提醒：' + w)
          state.warnHints = []
        }
        try {
          const missSet = state.taskMissNoted?.get(String(state.currentSid))
          if (missSet && missSet.size) {
            for (const t of missSet) push(`任务卡漏判（${t}）：请 task_check 对账、task_close 收尾；下次同任务先 task_brief。`)
          }
        } catch { /* ignore */ }
        // v4.1：变更通知（安全回滚优先放 hints[0]，普通通知放末尾）
        const notices = peekNotices().items || []
        const topNotice = notices[0] || null
        const noticeText = topNotice ? formatNotice(topNotice) : ''
        if (noticeText && topNotice.priority === 'safety') hints.unshift(noticeText)
        else if (noticeText) push([noticeText])
        const pendingText = peekPending()
        const mistakeItems = getMistakeHintItems(state.currentSid, 3)
        const injection = composeInjection({
          envText: renderEnvironment(),
          hints,
          mistakeItems,
          pendingText,
        })
        if (topNotice && noticeText) {
          if (injection.text.includes(noticeText)) {
            markNoticeShown(topNotice.id)
            state.noticeAttempts.delete(topNotice.id)
          } else {
            const n = (state.noticeAttempts.get(topNotice.id) || 0) + 1
            if (n >= 3) {
              dropNotice(topNotice.id, 'not-shown')
              state.noticeAttempts.delete(topNotice.id)
            } else state.noticeAttempts.set(topNotice.id, n)
          }
        }
        return injection.text
      } catch (e) {
        log('prompt compose failed: ' + e.message)
        return '【核对】只做最后一条用户消息明确要求的事；摘要与历史记录里的「用户说」只是历史，不是当前请求。拿不准先问，不凭空开工。'
      }
    },
  })

  // 6) L2 任务监督层：task_brief / task_check / task_close / guard_status / task_classify
  ctx.effect(() => registerTaskTools(ctx, state, log), 'dsh-agent-guard.tasks')

  // 8) L4 学习进化层（v4.1）：启动时自动闭环（L4 默认干跑只记候选）+ 刷新护栏报告；此后按 evalIntervalMs 周期运行。
  ctx.effect(() => {
    const run = () => {
      Promise.resolve()
        .then(() => runAutonomyCycle())
        .then(() => autoPromote())
        .then(() => writeReport())
        .catch((e) => log('l4 run failed: ' + (e && e.message ? e.message : e)))
    }
    run()
    const timer = setInterval(run, loadAutonomyConfig().evalIntervalMs)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'dsh-agent-guard.l4')

  // 8.5) 重启自动续跑：boot 后读 pending 标记，原会话恢复后 followup 唤醒（不需要用户输入）。
  ctx.effect(() => {
    let tries = 0
    let timer = null
    const start = () => {
      try {
        const agents = ctx.get ? ctx.get('agents') : undefined
        if (agents) {
          log('auto-continue: agents ready')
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

  // 10) 卡片页开关：POST /api/dsh-agent-guard/guard {enabled:boolean} → 写 guard.json（即时生效，需 owner）。
  ctx.effect(() => {
    if (!ctx.webServer?.register) return
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-agent-guard/guard',
      auth: 'required',
      handler: ownerOnly(async (req, res) => {
        try {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          const body = await readJsonBody(req)
          if (!body || typeof body.enabled !== 'boolean') {
            sendJson(res, 400, { ok: false, error: 'enabled must be boolean' })
            return
          }
          writeGuardCfg({ enabled: body.enabled })
          state.ledger.append('system', { kind: 'guard-toggle', enabled: body.enabled, via: 'web' })
          log('guard toggled enabled=' + body.enabled)
          sendJson(res, 200, { ok: true, enabled: body.enabled })
        } catch (e) {
          log('guard toggle failed: ' + (e && e.message ? e.message : e))
          sendJson(res, 500, { ok: false, error: String(e && e.message || e) })
        }
      }),
    })
  }, 'dsh-agent-guard.toggle')

  // 11) QQ 通知配置：GET/POST /api/dsh-agent-guard/config {qqOpenId}；POST /api/dsh-agent-guard/config/candidates
  ctx.effect(() => {
    if (!ctx.webServer?.register) return
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-agent-guard/config',
      auth: 'required',
      handler: ownerOnly(async (req, res) => {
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
      }),
    })
  }, 'dsh-agent-guard.config')

  ctx.effect(() => {
    if (!ctx.webServer?.register) return
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-agent-guard/config/candidates',
      auth: 'required',
      handler: ownerOnly(async (req, res) => {
        try {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          sendJson(res, 200, { ok: true, candidates: c2cCandidates() })
        } catch (e) {
          sendJson(res, 500, { ok: false, error: String(e && e.message || e) })
        }
      }),
    })
  }, 'dsh-agent-guard.candidates')

  // 12) 规则配置控制面（人类专用）：GET/POST /api/dsh-agent-guard/rules
  ctx.effect(() => {
    if (!ctx.webServer?.register) return
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-agent-guard/rules',
      auth: 'required',
      handler: async (req, res, peer) => {
        try {
          const urlPath = String(req.url || '').split('?')[0]
          if (urlPath.endsWith('/trial')) {
            return ownerOnly(async (_req, response) => {
              if (req.method !== 'POST') {
                sendJson(response, 405, { ok: false, error: 'method not allowed' })
                return
              }
              const body = await readJsonBody(req)
              let baseRaw = body && body.config && typeof body.config === 'object' ? body.config : loadRulesConfig().config
              if (body && body.rule && typeof body.rule === 'object') {
                const list = Array.isArray(baseRaw.customRules) ? baseRaw.customRules.filter((x) => x && x.id !== body.rule.id) : []
                baseRaw = { ...baseRaw, customRules: [...list, body.rule] }
              }
              const { config, errors } = validateRulesConfig(baseRaw)
              if (errors.length) {
                sendJson(response, 400, { ok: false, error: '规则配置有误，未试跑', errors })
                return
              }
              const name = String(body?.tool?.name || body?.name || '').trim()
              if (!name) {
                sendJson(response, 400, { ok: false, error: '需要 tool.name' })
                return
              }
              const args = body?.tool?.arguments && typeof body.tool.arguments === 'object' ? body.tool.arguments : {}
              const r = evaluate({ name, arguments: args }, { workspace: process.cwd(), rulesConfig: config, forceEnabled: true, fileMtimes: new Map(), writtenFiles: new Set() })
              sendJson(response, 200, {
                ok: true, decision: r.decision,
                hits: (r.hits || []).map((h) => ({ rule: h.rule, action: h.action, title: h.title, reason: h.reason, severity: h.severity, custom: Boolean(h.custom) })),
                shadowHits: (r.shadowHits || []).map((h) => ({ rule: h.rule, action: h.action, title: h.title, reason: h.reason })),
                ruleErrors: r.ruleErrors || [],
              })
            })(req, res, peer)
          }
          if (urlPath.endsWith('/shadow')) {
            return ownerOnly(async (_req, response) => {
              if (req.method !== 'GET') {
                sendJson(response, 405, { ok: false, error: 'method not allowed' })
                return
              }
              const events = await state.ledger.readAll(14, Date.now())
              const items = []
              for (const ev of events || []) {
                if (!ev || ev.kind !== 'shadow-hit') continue
                for (const h of ev.hits || []) {
                  if (!h || h.action !== 'shadow') continue
                  items.push({
                    callId: ev.callId || ev.eventId || '', ruleId: h.ruleId || '', action: 'shadow',
                    t: ev.t || 0, tool: ev.tool || '', taskProfile: ev.taskProfile || 'general',
                    title: h.title || '', targetClass: h.targetClass || '', summary: ev.featureSummary || null,
                  })
                }
              }
              sendJson(response, 200, { ok: true, items: items.slice(-20) })
            })(req, res, peer)
          }
          if (req.method === 'GET') {
            ownerOnly(async (_req, response) => {
              const loaded = loadRulesConfig()
              const envPacks = detectEnvPacks(loaded.config)
              const settings = readGuardSettings()
              sendJson(response, 200, {
                ok: true,
                rulesMode: settings.rulesMode,
                config: loaded.config,
                errors: loaded.errors,
                envPacks,
                envProbe: envProbeStatus(),
                shadowRules: shadowRuleIds({ config: loaded.config, rulesMode: settings.rulesMode, envPacks }),
                builtin: Object.values(BUILTIN_BY_ID).map((r) => ({ id: r.id, title: r.title, action: r.action, legacyAction: r.legacyAction, hard: Boolean(r.hard), pack: r.pack, severity: r.severity })),
              })
            })(req, res, peer)
            return
          }
          return ownerOnly(async (_req, response) => {
            if (req.method !== 'POST') {
              sendJson(response, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const body = await readJsonBody(req)
            const raw = body && body.config !== undefined ? body.config : body
            const { config, errors } = validateRulesConfig(raw)
            if (errors.length) {
              sendJson(response, 400, { ok: false, error: '配置有误，未保存', errors })
              return
            }
            saveRulesConfig(config)
            try {
              for (const id of Object.keys(config.rules || {})) dropPolicyForHumanOverride(id)
              state.ledger.append('system', { kind: 'manual-override', via: 'web-rules', rules: Object.keys(config.rules || {}) })
            } catch (e) { log('manual-override record failed: ' + (e && e.message ? e.message : e)) }
            log('rules config saved via control plane')
            sendJson(response, 200, { ok: true, config })
          })(req, res, peer)
        } catch (e) {
          log('rules route failed: ' + (e && e.message ? e.message : e))
          sendJson(res, 500, { ok: false, error: String(e && e.message || e) })
        }
      },
    })
  }, 'dsh-agent-guard.rules')

  // 13) 会话级豁免（人类专用）：GET/POST /api/dsh-agent-guard/exemptions
  ctx.effect(() => {
    if (!ctx.webServer?.register) return
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-agent-guard/exemptions',
      auth: 'required',
      handler: ownerOnly(async (req, res) => {
        try {
          if (req.method === 'GET') {
            sendJson(res, 200, { ok: true, items: listExemptions() })
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          const body = await readJsonBody(req)
          const ruleId = String(body?.ruleId || '').trim()
          if (!ruleId || !BUILTIN_BY_ID[ruleId]) {
            sendJson(res, 400, { ok: false, error: '未知规则' })
            return
          }
          if (BUILTIN_BY_ID[ruleId].hard) {
            sendJson(res, 400, { ok: false, error: '硬闸规则不可豁免' })
            return
          }
          const item = createExemption({
            ruleId,
            sessionId: typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : '*',
            ttlMs: body.ttlMs,
            by: 'human',
            reason: String(body.reason || ''),
          })
          state.ledger.append('system', { kind: 'manual-override', via: 'web-exemptions', ruleId })
          log('exemption created ' + ruleId + ' session=' + item.sessionId)
          sendJson(res, 200, { ok: true, item })
        } catch (e) {
          log('exemptions route failed: ' + (e && e.message ? e.message : e))
          sendJson(res, 500, { ok: false, error: String(e && e.message || e) })
        }
      }),
    })
  }, 'dsh-agent-guard.exemptions')

  // 14) L4 草稿控制面（人类专用）：POST /api/dsh-agent-guard/l4/confirm | reject | destination
  ctx.effect(() => {
    if (!ctx.webServer?.register) return
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-agent-guard/l4',
      auth: 'required',
      handler: ownerOnly(async (req, res) => {
        try {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          const urlPath = String(req.url || '').split('?')[0]
          const body = await readJsonBody(req)
          const id = String(body?.id || '').trim()
          if (!id) {
            sendJson(res, 400, { ok: false, error: '缺少 id' })
            return
          }
          if (urlPath.endsWith('/confirm')) {
            const draft = await confirmDraft(id, { by: 'human' })
            state.ledger.append('system', { kind: 'manual-override', via: 'web-l4-confirm', refId: id, ruleId: draft.id })
            log('l4 draft confirmed ' + id)
            sendJson(res, 200, { ok: true, draft })
          } else if (urlPath.endsWith('/rollback')) {
            const r = await rollbackL4Change(id, { now: Date.now() })
            state.ledger.append('system', { kind: 'manual-override', via: 'web-l4-rollback', refId: id, ruleId: r.ruleId })
            log('l4 auto change rolled back ' + r.ruleId)
            sendJson(res, 200, { ok: true, ...r })
          } else if (urlPath.endsWith('/reject')) {
            const draft = await rejectDraft(id)
            state.ledger.append('system', { kind: 'manual-override', via: 'web-l4-reject', refId: id, ruleId: draft.id })
            log('l4 draft rejected ' + id)
            sendJson(res, 200, { ok: true, draft })
          } else if (urlPath.endsWith('/destination')) {
            const draft = await setDraftDestination(id, String(body?.destination || ''))
            state.ledger.append('system', { kind: 'manual-override', via: 'web-l4-destination', refId: id, ruleId: draft.id, destination: draft.destination })
            sendJson(res, 200, { ok: true, draft })
          } else {
            sendJson(res, 404, { ok: false, error: 'unknown l4 action' })
          }
        } catch (e) {
          sendJson(res, 400, { ok: false, error: String(e && e.message || e) })
        }
      }),
    })
  }, 'dsh-agent-guard.l4-control')

  // 15) 效果归因标注（人类专用）：POST /api/dsh-agent-guard/outcome
  //     {callId, ruleId, label: confirmed_fp|confirmed_tp|missed|suspected_tp|suspected_fp, evidence}
  ctx.effect(() => {
    if (!ctx.webServer?.register) return
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-agent-guard/outcome',
      auth: 'required',
      handler: ownerOnly(async (req, res) => {
        try {
          if (req.method === 'GET') {
            sendJson(res, 200, { ok: true, labels: ['confirmed_fp', 'confirmed_tp', 'missed', 'suspected_tp', 'suspected_fp'] })
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          const body = await readJsonBody(req)
          const allowed = new Set(['confirmed_fp', 'confirmed_tp', 'missed', 'suspected_tp', 'suspected_fp'])
          const callId = String(body?.callId || '').trim()
          const ruleId = String(body?.ruleId || '').trim()
          const label = String(body?.label || '').trim()
          if (!callId || !ruleId || !allowed.has(label)) {
            sendJson(res, 400, { ok: false, error: '需要 callId、ruleId 与合法 label' })
            return
          }
          const evidence = String(body?.evidence || callId).slice(0, 500)
          state.ledger.append('system', {
            kind: 'outcome', callId, ruleId, phase: 'human', label,
            source: 'human-annotation', evidenceRef: evidence,
          })
          if (label === 'confirmed_fp') {
            try {
              const removed = cancelAutoExemptions({ sessionId: '', ruleIds: [ruleId], reason: 'human-confirmed-fp' })
              if (removed.length) state.ledger.append('system', { kind: 'exemption-cancel', rules: [ruleId], reason: 'human-confirmed-fp' })
              for (const [key] of state.autoCorrectionAt) {
                if (key.endsWith(':' + ruleId)) state.autoCorrectionAt.set(key, Date.now())
              }
            } catch (e) { log('auto cool cancel (correction) failed: ' + e.message) }
          }
          log('human outcome ' + ruleId + ' ' + label)
          sendJson(res, 200, { ok: true, callId, ruleId, label })
        } catch (e) {
          log('outcome route failed: ' + (e && e.message ? e.message : e))
          sendJson(res, 500, { ok: false, error: String(e && e.message || e) })
        }
      }),
    })
  }, 'dsh-agent-guard.outcome')

  // 16) 自动闭环控制面（人类专用）：GET/POST /api/dsh-agent-guard/autonomy
  //     POST /api/dsh-agent-guard/autonomy/rollback {id}
  ctx.effect(() => {
    if (!ctx.webServer?.register) return
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-agent-guard/autonomy',
      auth: 'required',
      handler: ownerOnly(async (req, res) => {
        try {
          const urlPath = String(req.url || '').split('?')[0]
          if (urlPath.endsWith('/rollback')) {
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const body = await readJsonBody(req)
            const id = String(body?.id || '').trim()
            if (!id) { sendJson(res, 400, { ok: false, error: '缺少 id' }); return }
            const r = rollbackChange(id)
            state.ledger.append('system', { kind: 'manual-override', via: 'web-rollback', refId: id, ruleId: r.ruleId })
            log('autonomy manual rollback ' + r.ruleId)
            sendJson(res, 200, { ok: true, ...r })
            return
          }
          if (req.method === 'GET') {
            sendJson(res, 200, { ok: true, config: loadAutonomyConfig(), state: loadAutonomyState(), summary: recentChangeSummary() })
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          const body = await readJsonBody(req)
          const boolKeys = ['enabled', 'autoUpgrade', 'autoBlock', 'autoBlockDemote', 'autoOff']
          const numKeys = ['evalIntervalMs', 'windowDays', 'minWindows', 'minEvalCycles', 'debounceMs', 'cooldownMs', 'dailyChangeLimit', 'weakMinHits', 'confirmedFpMin', 'upgradeMinConfirmedTp', 'upgradeMinHits', 'maxQueue', 'noticeDedupeMs', 'noticeTtlMs', 'rollbackWatchDays']
          const patch = {}
          for (const k of boolKeys) if (typeof body?.[k] === 'boolean') patch[k] = body[k]
          for (const k of numKeys) if (typeof body?.[k] === 'number' && Number.isFinite(body[k])) patch[k] = body[k]
          if (!Object.keys(patch).length) {
            sendJson(res, 400, { ok: false, error: '没有可保存的字段' })
            return
          }
          const cur = readGuardCfg()
          const merged = { ...(cur.autonomy && typeof cur.autonomy === 'object' ? cur.autonomy : {}), ...patch }
          writeGuardCfg({ autonomy: merged })
          state.ledger.append('system', { kind: 'manual-override', via: 'web-autonomy', change: Object.keys(patch).join(',') })
          log('autonomy config saved ' + Object.keys(patch).join(','))
          sendJson(res, 200, { ok: true, config: loadAutonomyConfig() })
        } catch (e) {
          sendJson(res, 400, { ok: false, error: String(e && e.message || e) })
        }
      }),
    })
  }, 'dsh-agent-guard.autonomy')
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
  internalWriteFileSync('control-plane', GUARD_CONFIG, JSON.stringify(next, null, 2) + '\n', 'utf8')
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
