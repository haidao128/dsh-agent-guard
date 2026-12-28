// L2 任务监督层（方案第四节）：task_brief / task_check / task_close 三个工具。
// - task_brief：开工卡（目标/位置/验收/已有材料）+ 大纲闸门 + 错题 Top-K 提醒
// - task_check：收尾对账（读账本最近的拦截/告警/失败 + 待确认副作用）
// - task_close：三类收尾（none / lite / full），六项自检 + 反思三问，失败自动记错题
import path from 'node:path'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { QQBOT_WORKSPACE, GUARD_DIR, dshHome, HOME, PENDING_CHECK_FILE, CHECKS_DIR, RULES_L4_FILE } from './paths.js'
import { loadMistakes, saveMistakes, topMistakes, recordError, markSuccess, weightOf, reviewMistakes } from './mistakes.js'
import { addDraft, extractDraftCandidate, writeReport, activeChecklistItems } from './l4.js'
import { writeTaskState, readTaskState, clearTaskState, clearPending, markTaskChecked } from './pending.js'
import { classifyTask, formatClassification } from './task-classify.js'
import { classifyProfiles, initialProfileState, updateProfileState, profileChecks, describeProfile } from './profiles.js'
import { loadExemptions, cancelAutoExemptions } from './exemptions.js'
import { formatMistakeHint } from './composer.js'
import { consumeChangeSummary, loadAutonomyState } from './autonomy.js'
import { sessionIdOf, guardEnabled } from './core.js'
import { summarizeSuppressed } from './throttle.js'
import { loadRulesConfig, readGuardSettings, detectEnvPacks, offRuleIds } from './rules.js'
import { internalWriteFileSync, internalAppendFileSync, internalRenameSync, internalRmSync } from './internal-capability.js'

// 正式方案/大纲的默认记忆库位置（老大 2026-12-15 定：方案页不放 workspace，统一放记忆库 projects/active）
const MEMORY_ACTIVE_DIR = path.join(HOME, '.memory', 'projects', 'active')

function frozenRulesForSession(sid) {
  const set = new Set()
  try {
    const now = Date.now()
    const items = loadExemptions().items || []
    for (const e of items
      .filter((e) => Number(e.expiresAt) > now && (e.sessionId === '*' || e.sessionId === String(sid)))
      .map((e) => String(e.ruleId))) set.add(e)
  } catch {
    /* ignore */
  }
  try {
    const loaded = loadRulesConfig()
    const settings = readGuardSettings()
    const envPacks = detectEnvPacks(loaded.config)
    let autoPolicy = null
    try { autoPolicy = loadAutonomyState()?.policy || null } catch { /* ignore */ }
    for (const id of offRuleIds({ config: loaded.config, rulesMode: settings.rulesMode, envPacks, autoPolicy })) set.add(id)
    try {
      const raw = JSON.parse(fs.readFileSync(RULES_L4_FILE, 'utf8').replace(/^\uFEFF/, ''))
      for (const d of raw?.drafts || []) {
        if (!d) continue
        if (d.state === 'rejected' || d.action === 'off') {
          for (const id of [d.id, d.mistakeRuleId, d.ruleId]) if (id) set.add(String(id))
        }
      }
    } catch { /* ignore */ }
  } catch { /* ignore */ }
  return set
}

// 可移植：优先 QQ 工作区（装了 QQ 插件时），否则退到 DSH 主目录——不写死任何机器路径。
function workspaceDir() {
  try {
    return fs.existsSync(QQBOT_WORKSPACE) ? QQBOT_WORKSPACE : dshHome()
  } catch {
    return dshHome()
  }
}

// 复杂任务判定（方案：命中插件/DSH 配置路径、关键词、多步工具调用；工具调用数无法预知，用文本关键词代替）
const COMPLEX_TRIGGERS = [
  'plugins', '插件', '重构', '迁移', '批量删除', '批量', '配置', '部署', '发布', 'publish',
  'release', 'guard', 'housekeeper', '.dsh', '系统', '清理', '删除', '权限', '快照', '升级',
  '改造', '重写', '多步', '多个文件', '整个目录', '全量',
]

export function detectComplex(goal, where, done) {
  const text = [goal, where, done].join(' ').toLowerCase()
  return COMPLEX_TRIGGERS.some((k) => text.includes(k.toLowerCase()))
}

export function existingEmpty(existing) {
  const s = String(existing || '').trim()
  return !s || /^(无|没有|none|n\/a|暂无|null)$/i.test(s)
}

function nowDate() {
  const d = new Date()
  const pad = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
}

function slugOf(text) {
  return String(text || 'task').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40) || 'task'
}

function textOutput() {
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  }
}

function describeReminder(r) {
  const ev = r.evidence ? '，证据：' + String(r.evidence).slice(0, 60) : ''
  return `${r.ruleId} · ${r.type}（W=${r.W}，M=${r.M}，×${r.count}${ev}）`
}

// v4.1 独立检查回流：checks/*.json → outcome（自动源只记 suspected，confirmed_* 仅来自控制面显式标注）+ 新草稿（进入 L4 评估流）。
// 处理过落在 checks-ingested.json，占位文件（ok=null）跳过，幂等可重入。
const CHECK_RULE_RE = /\b(G\d+|l4-[\w-]+)\b/g
function checksProcessedFile() { return path.join(GUARD_DIR, 'checks-ingested.json') }
function loadChecksProcessed() {
  try { return JSON.parse(fs.readFileSync(checksProcessedFile(), 'utf8').replace(/^\uFEFF/, '')) } catch { return { files: {} } }
}
function saveChecksProcessed(db) {
  try {
    fs.mkdirSync(GUARD_DIR, { recursive: true })
    internalWriteFileSync('taskguard', checksProcessedFile(), JSON.stringify(db, null, 2) + '\n', 'utf8')
  } catch { /* ignore */ }
}

export async function ingestChecks(state, log = () => {}) {
  const result = { scanned: 0, ingested: 0, outcomes: 0, drafts: 0, skipped: 0 }
  try {
    if (!fs.existsSync(CHECKS_DIR)) return result
    const db = loadChecksProcessed()
    if (!db.files || typeof db.files !== 'object') db.files = {}
    const files = fs.readdirSync(CHECKS_DIR).filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort()
    for (const name of files) {
      if (db.files[name]) continue
      result.scanned++
      let obj
      try { obj = JSON.parse(fs.readFileSync(path.join(CHECKS_DIR, name), 'utf8').replace(/^\uFEFF/, '')) } catch { result.skipped++; continue }
      if (!obj || typeof obj !== 'object') { result.skipped++; continue }
      if (typeof obj.ok !== 'boolean' && !Array.isArray(obj.findings) && !Array.isArray(obj.issues)) { result.skipped++; continue }
      if (obj.started === true && obj.ok === null) { result.skipped++; continue }
      const stamp = name.replace(/\.json$/, '')
      const findings = Array.isArray(obj.findings) ? obj.findings : []
      const issues = Array.isArray(obj.issues) ? obj.issues : []
      const points = Array.isArray(obj.points) ? obj.points : []
      const items = [...findings, ...issues]
      const ctxSamples = points.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).slice(0, 6)
      let outcomeCount = 0
      let draftCount = 0
      let idx = 0
      for (const item of items) {
        const text = typeof item === 'string' ? item : String(item?.text || item?.issue || item?.evidence || item?.summary || (item ? JSON.stringify(item) : ''))
        if (!text.trim()) continue
        const explicitRule = (item && typeof item === 'object') ? String(item.ruleId || item.rule || '').trim() : ''
        const explicitLabel = (item && typeof item === 'object') ? String(item.label || '').trim() : ''
        const matched = text.match(CHECK_RULE_RE) || []
        const ruleId = explicitRule || matched[0] || ''
        // v4.2 §2：独立检查是自动产出，只能记 suspected，不得产出 confirmed_tp/fp 或 missed
        const autoLabel = /false.?positive|误报/i.test(text) ? 'suspected_fp' : 'suspected_tp'
        const label = ['suspected_tp', 'suspected_fp'].includes(explicitLabel)
          ? explicitLabel
          : (explicitLabel === 'confirmed_fp' || explicitLabel === 'confirmed_tp' ? (explicitLabel === 'confirmed_fp' ? 'suspected_fp' : 'suspected_tp') : autoLabel)
        if (ruleId) {
          try {
            state.ledger.append('system', {
              kind: 'outcome', callId: `check-${stamp}-${idx}`, ruleId,
              phase: 'check', label, source: 'independent-check', evidenceRef: `checks/${name}`,
            })
            outcomeCount++
          } catch (e) { log('check outcome failed: ' + (e && e.message ? e.message : e)) }
        } else {
          try {
            const r = await addDraft({
              title: text.slice(0, 160),
              evidence: `独立检查 ${name}: ${text}`.slice(0, 500),
              provenance: { confirmed: false, source: 'independent-check', checkFile: name },
              sessionId: `check-${stamp}`,
              contextSamples: [text, ...ctxSamples],
            })
            if (!r.duplicate) draftCount++
          } catch (e) { log('check draft failed: ' + (e && e.message ? e.message : e)) }
        }
        idx++
      }
      if (obj.ok === false && items.length === 0) {
        try {
          const r = await addDraft({
            title: `独立检查未通过（${stamp}）`,
            evidence: `独立检查 ${name} ok=false（无 findings）`.slice(0, 500),
            provenance: { confirmed: false, source: 'independent-check', checkFile: name },
            sessionId: `check-${stamp}`,
            contextSamples: [String(obj.checkedAt || stamp), ...ctxSamples],
          })
          if (!r.duplicate) draftCount++
        } catch (e) { log('check draft failed: ' + (e && e.message ? e.message : e)) }
      }
      db.files[name] = { ok: obj.ok ?? null, ingestedAt: new Date().toISOString(), stamp, outcomes: outcomeCount, drafts: draftCount }
      saveChecksProcessed(db)
      result.ingested++
      result.outcomes += outcomeCount
      result.drafts += draftCount
    }
  } catch (e) {
    log('ingestChecks failed: ' + (e && e.message ? e.message : e))
  }
  return result
}

function makeBriefTool(state, log) {
  return {
    name: 'task_brief',
    description: '开工卡：一句话目标、改哪里、怎么算完成、已有材料。复杂任务没大纲会拒绝开工——正式方案/大纲放记忆库 projects/active（$HOME/.memory/projects/active，带 frontmatter 的 .md，同步 index），或任务进度大纲 outlines/<date>-<slug>.md；同时给最相关的错题提醒（按权重排序 Top-K）。',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '一句话目标' },
        where: { type: 'string', description: '改哪里：文件/目录/插件/配置' },
        done: { type: 'string', description: '怎么算完成（验收标准）' },
        existing: { type: 'string', description: '已有材料/大纲/上下文；没有就写「无」' },
      },
      required: ['goal', 'where', 'done', 'existing'],
      additionalProperties: false,
    },
    output: textOutput(),
    async execute(args, exec) {
      const { goal = '', where = '', done = '', existing = '' } = args || {}
      const sid = sessionIdOf(exec)
      const complex = detectComplex(goal, where, done)
      const text = [goal, where, done].join(' ')
      const cls = classifyProfiles(goal, where, done)
      let checkIngest = null
      try { checkIngest = await ingestChecks(state, log) } catch { /* ignore */ }
      const prevTask = readTaskState()
      const profileState = (prevTask && prevTask.profileState && String(prevTask.goal) === String(goal))
        ? updateProfileState(prevTask.profileState, cls, { now: Date.now(), source: 'task_brief' }).state
        : initialProfileState(cls, { source: 'task_brief' })
      try {
        await taskSnapshot(log, String(goal).slice(0, 60))
      } catch (e) {
        log('task snapshot skipped: ' + e.message)
      }
      try {
        const db = await loadMistakes()
        const reviewed = reviewMistakes(db, Date.now(), { frozenRuleIds: frozenRulesForSession(sid) })
        if (reviewed > 0) await saveMistakes(db)
        const top = topMistakes(db, text, 5, { frozenRuleIds: frozenRulesForSession(sid) })
        state.ledger.append(sid, {
          kind: 'task-brief', complex,
          goal: String(goal).slice(0, 200),
          profile: { primary: profileState.primary, secondary: profileState.secondary },
          reminders: top.map((r) => ({ id: r.id, ruleId: r.ruleId, P: r.P })),
        })
        if (complex && existingEmpty(existing)) {
          const file = `outlines/${nowDate()}-${slugOf(goal)}.md`
          throw new Error(
            `OUTLINE_REQUIRED：这是个复杂任务（命中：${[goal, where, done].join(' ').slice(0, 80)}），但 existing 为空。` +
            `先把正式方案/大纲写进记忆库 ${MEMORY_ACTIVE_DIR}（带 title/date/type/salience/summary frontmatter 的 .md，并同步 index.md），` +
            `或写任务进度大纲 ${file}；把路径填进 existing，再调用 task_brief。`,
          )
        }
        const lines = []
        lines.push('📋 开工卡')
        lines.push(`目标：${goal}`)
        lines.push(`位置：${where}`)
        lines.push(`验收：${done}`)
        lines.push(`已有：${existing || '无'}`)
        lines.push(`复杂判定：${complex ? '是（已过大纲闸门）' : '否（轻任务）'}`)
        lines.push(`任务画像：${describeProfile(profileState)}（纯代码判定，0 token）`)
        lines.push(`自动闭环：${consumeChangeSummary() || '最近自动变更：无'}`)
        if (checkIngest && checkIngest.ingested) {
          lines.push(`🔍 独立检查回流：${checkIngest.ingested} 份（outcome ${checkIngest.outcomes}，新草稿 ${checkIngest.drafts}）`)
        }
        try {
          const checklists = activeChecklistItems(4)
          if (checklists.length) lines.push(`✅ L4 自动启用检查项：${checklists.map((c) => c.title).join('；')}`)
        } catch { /* ignore */ }
        if (top.length) {
          lines.push('')
          lines.push('⚠️ 跟这个任务相关的错题（按权重排序，最多 5 条）：')
          top.forEach((r, i) => lines.push(`${i + 1}. ${describeReminder(r)}`))
          lines.push('先看有没有踩同类坑；收工用 task_close 对账。')
        } else {
          lines.push('（错题本里没有命中这个任务的记录）')
        }
        // 方案 2 修订（2026-12-10）：task_close 排队的独立检查由下一轮 lead 用 subagent 工具派出，
        // 开工卡这里消费并提示（插件 agents.create 的检查 agent 在 turn-stopping 后不会被调度）。
        let pendingCheck = null
        try {
          if (fs.existsSync(PENDING_CHECK_FILE)) {
            pendingCheck = JSON.parse(fs.readFileSync(PENDING_CHECK_FILE, 'utf8').replace(/^\uFEFF/, ''))
            try { internalRmSync('pending', PENDING_CHECK_FILE, { force: true }) } catch { /* ignore */ }
            if (pendingCheck && pendingCheck.expiresAt && Date.now() > pendingCheck.expiresAt) {
              try { internalAppendFileSync('taskguard', path.join(GUARD_DIR, 'guard.log'), `[${new Date().toISOString()}] queued-check: expired (mode=${String(pendingCheck.mode || 'unknown')})\n`, 'utf8') } catch { /* ignore */ }
              pendingCheck = null
            } else {
              try { internalAppendFileSync('taskguard', path.join(GUARD_DIR, 'guard.log'), `[${new Date().toISOString()}] queued-check: consumed (mode=${String(pendingCheck.mode || 'unknown')})\n`, 'utf8') } catch { /* ignore */ }
            }
          }
        } catch { /* ignore */ }
        if (pendingCheck) {
          lines.push('')
          lines.push('🔍 待派独立检查（上一轮 task_close 排队，方案 2）：用 subagent 工具派一个无上下文的检查 agent，**只读**（只用 read/glob/grep，不写文件、不删改、不执行命令），按下面检查点核对：')
          const pts = Array.isArray(pendingCheck.verify) ? pendingCheck.verify : (pendingCheck.verify && typeof pendingCheck.verify === 'object' ? Object.values(pendingCheck.verify) : [])
          for (const v of pts.slice(0, 6)) {
            if (v && v.item) lines.push('  - ' + v.item + (v.ok === false ? '（上轮未通过）' : ''))
          }
          lines.push('  检查点必须覆盖：交付物位置、新旧一致、副作用记录、发布成功、重启生效、无残留临时文件。')
          if (pendingCheck.summary) lines.push('  上一轮总结：' + String(pendingCheck.summary).slice(0, 200))
          lines.push('  派完让检查 agent 把结论写进 ~/.dsh-agent-guard/checks/<时间戳>.json（ok/points/findings）；检查 agent 不得改任何文件。')
          lines.push('  检查完成后清理检查 agent 的会话目录：~/.dsh/sessions/<slug>/<checkSessionId>/（用 session_delete 或手动删除），避免 subagent 会话堆积。')
        }
        // 机制：上一个任务没收尾就开新任务 → 直接提醒（不靠自觉）
        let staleNote = ''
        let prevUnfinished = null
        try {
          const prev = readTaskState()
          if (prev && prev.goal && String(prev.goal) !== String(goal)) {
            prevUnfinished = prev
            staleNote = `⚠️ 上一个任务还没收尾（task_close 未执行）：「${String(prev.goal).slice(0, 60)}」——先把它收尾（task_check + task_close）或明确放弃，再开新任务。`
          }
        } catch {
          /* 检查失败不阻塞开工 */
        }
        if (staleNote) lines.push('', staleNote)
        if (prevUnfinished) {
          try {
            state.ledger.append(sid, { kind: 'task-miss', type: 'MISSING_TASK_CLOSE', goal: String(prevUnfinished.goal).slice(0, 120), reason: 'new_task_brief' })
          } catch { /* ignore */ }
        }
        // 分块推进（老大要求 2026-12-10）：长任务拆块、一轮只做一块，避免单轮阻塞崩溃丢状态
        lines.push('')
        lines.push('🧩 分块推进（老大 2026-12-10 要求）：这个任务超过一轮能稳做完的话，先拆成 2~5 块，本轮只推进第一块；每块结束用 task_close 收尾、summary 写「下一块：…」，等下一轮开工卡/续跑接上。别在一轮里硬做完——轮次越长越容易阻塞崩溃丢状态。')
        // 重启续跑：记下未收尾任务（task_close 时清除）
        writeTaskState({
          goal, where, done, sessionId: sid, profileState, complex,
          reminders: top.map((r) => String(r.ruleId || '')).filter(Boolean),
        })
        try {
          state.taskMissNoted?.delete(String(sid))
          state.unbriefedWrites?.delete(String(sid))
        } catch { /* ignore */ }
        return lines.join('\n')
      } catch (e) {
        throw e
      }
    },
  }
}

function makeCheckTool(state, log) {
  return {
    name: 'task_check',
    description: '收尾对账：读本会话账本最近的拦截/告警/失败调用，列出需要确认的副作用。收工前先跑一次。',
    parameters: {
      type: 'object',
      properties: {
        focus: { type: 'string', description: '可选：只关注某个方面（如发布、重启、删除）' },
      },
      additionalProperties: false,
    },
    output: textOutput(),
    async execute(args, exec) {
      const sid = sessionIdOf(exec)
      const focus = String(args?.focus || '')
      try { markTaskChecked() } catch { /* ignore */ }
      try { state.taskMissNoted?.get(String(sid))?.delete('MISSING_TASK_CHECK') } catch { /* ignore */ }
      try {
        const events = await state.ledger.readRecent(sid, 40)
        const blocks = events.filter((e) => e.kind === 'block')
        const warns = events.filter((e) => e.kind === 'warn')
        const shadows = events.filter((e) => e.kind === 'shadow-hit')
        const fails = events.filter((e) => e.kind === 'result' && e.failed)
        const suppressed = summarizeSuppressed(events, { limit: 6 })
        const lines = ['🧾 收尾对账（最近 ' + events.length + ' 条账本）']
        lines.push(`拦截：${blocks.length} 条${blocks.length ? '（' + blocks.map((b) => `${b.tool}:${(b.rules || []).join('/')}`).slice(0, 5).join('；') + '）' : ''}`)
        lines.push(`告警：${warns.length} 条${warns.length ? '（' + warns.map((w) => `${w.tool}:${(w.rules || []).join('/')}`).slice(0, 5).join('；') + '）' : ''}`)
        if (suppressed.length) {
          lines.push(`节流/聚合告警（已进账本）：${suppressed.map((s) => `${s.ruleId}×${s.count}`).join(' · ')}`)
        }
        lines.push(`shadow 命中（只记录不打扰）：${shadows.length} 条`)
        lines.push(`失败调用：${fails.length} 条${fails.length ? '（' + fails.map((f) => f.tool).slice(0, 5).join('；') + '）' : ''}`)
        try {
          const ing = await ingestChecks(state, log)
          if (ing.ingested) lines.push(`独立检查回流：${ing.ingested} 份（outcome ${ing.outcomes}，新草稿 ${ing.drafts}）`)
        } catch { /* ignore */ }
        if (focus) lines.push(`关注：${focus}`)
        lines.push('')
        lines.push('收工六项速查：交付物位置 / 新旧一致 / 副作用有记录 / 发布成功 / 重启生效 / 无残留临时文件。')
        try {
          const ts = readTaskState()
          if (ts?.profileState) lines.push(`画像专属清单：${profileChecks(ts.profileState, 6).join(' / ')}`)
        } catch { /* ignore */ }
        try {
          const checklists = activeChecklistItems(4)
          if (checklists.length) lines.push(`L4 自动启用检查项：${checklists.map((c) => c.title).join('；')}`)
        } catch { /* ignore */ }
        lines.push('确认完用 task_close 把结果填进去（verify 数组）。')
        return lines.join('\n')
      } catch (e) {
        log('task_check failed: ' + e.message)
        throw e
      }
    },
  }
}

// 硬证据模式（确认 confirmed 用；没有硬证据只记 suspected）
const HARD_EVIDENCE = /exit[_ ]?code\s*[!=]=?\s*[1-9]|不存在|未生成|未保存|失败|error|不响应|版本不对|diff|错误|异常/i

function makeCloseTool(state, log, ctx) {
  return {
    name: 'task_close',
    description: '收尾卡：三类收尾（none=无副作用 / lite=有副作用 / full=出错或高风险）。填六项自检（verify）和本次暴露的错误（mistakes）；有硬证据的错误才算 confirmed，否则只记 suspected。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['none', 'lite', 'full'], description: '收尾类型：none 普通成功无副作用；lite 有副作用；full 出错或高风险' },
        summary: { type: 'string', description: '一行改动 / 自证 / 待办' },
        verify: {
          type: 'array',
          description: '六项自检结果（交付物位置/新旧一致/副作用记录/发布成功/重启生效/无残留临时文件）',
          items: {
            type: 'object',
            properties: {
              item: { type: 'string', description: '检查项' },
              ok: { type: 'boolean', description: '是否通过' },
              evidence: { type: 'string', description: '证据（通过或失败的原因）' },
              ruleId: { type: 'string', description: '可选：关联的错题/规则 ID（成功时给对应错题记 success streak）' },
            },
            required: ['item', 'ok'],
            additionalProperties: false,
          },
        },
        mistakes: {
          type: 'array',
          description: '本次暴露的错误（可选；confirm=true 需要硬证据）',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', description: '错误类型（如 CLOSE_LITE / G13 / OUTLINE_MISS）' },
              ruleId: { type: 'string', description: '关联规则或检查项 ID' },
              severity: { type: 'number', description: '1 可改 / 3 返工 / 5 不可逆' },
              evidence: { type: 'string', description: '硬证据（exit≠0、回读失败等）；没有就留空' },
              confirm: { type: 'boolean', description: '是否有硬证据可升 confirmed' },
            },
            required: ['type', 'ruleId'],
            additionalProperties: false,
          },
        },
        improve: { type: 'string', description: '可选：反思三问结论（哪里做对/哪里要改/能沉淀成什么）' },
      },
      required: ['mode', 'summary'],
      additionalProperties: false,
    },
    output: textOutput(),
    async execute(args, exec) {
      const { mode = 'lite', summary = '', verify = [], mistakes = [], improve = '' } = args || {}
      const sid = sessionIdOf(exec)
      try {
        let closeIngest = null
        try { closeIngest = await ingestChecks(state, log) } catch { /* ignore */ }
        const closingTask = readTaskState()
        const frozenRuleIds = frozenRulesForSession(sid)
        const db = await loadMistakes()
        const verifyList = Array.isArray(verify) ? verify.slice() : []
        if (mode !== 'none') {
          const explicitVerify = Array.isArray(verify)
            ? verify.filter((v) => v && typeof v.item === 'string' && v.item.trim() && (v.ok === true || v.ok === false))
            : []
          if (explicitVerify.length === 0 || explicitVerify.length !== verify.length) {
            throw new Error('VERIFY_REQUIRED：mode=lite/full 的 task_close 必须在 verify 里至少填 1 条真实自检（item + ok:true/false + evidence）；ok 为空的画像自动检查不算。请补齐六项自检后重试（task-state 保留，不会丢）。')
          }
        }
        try {
          const reviewed = reviewMistakes(db, Date.now(), { frozenRuleIds })
          if (reviewed > 0) await saveMistakes(db)
        } catch { /* ignore */ }
        try {
          const seen = new Set(verifyList.map((v) => String((v && v.item) || '').trim()))
          for (const rawItem of profileChecks(closingTask?.profileState, 10) || []) {
            if (verifyList.length >= 10) break
            const text = String(rawItem || '').trim()
            if (!text || seen.has(text) || seen.has('画像自检：' + text)) continue
            seen.add(text)
            seen.add('画像自检：' + text)
            verifyList.push({ item: '画像自检：' + text, ok: null, evidence: '（自动补入的画像自检项，请核对）' })
          }
        } catch { /* ignore */ }
        const failed = verifyList.filter((v) => v && v.ok === false)
        const closeFailedRules = [...new Set([
          ...failed.flatMap((v) => String((v && v.item) || '').match(/\b(?:G\d+|l4-[\w-]+)\b/g) || []),
          ...(mistakes || []).map((m) => String(m && m.ruleId || '').trim()).filter(Boolean),
        ])]
        const recorded = []
        // 1) verify 未通过项 → 记 suspected（有硬证据才升 confirmed）
        for (const v of failed) {
          const hard = HARD_EVIDENCE.test(String(v.evidence || ''))
          const rec = recordError(db, {
            type: 'CLOSE_' + String(mode).toUpperCase(),
            ruleId: String(v.item || 'VERIFY').slice(0, 60),
            severity: mode === 'full' ? 5 : 3,
            evidence: String(v.evidence || '').slice(0, 200),
            mode: hard ? 'confirm' : 'suspect',
            sourceRuleIds: [String(v.item || 'VERIFY').slice(0, 60)],
            sessionId: String(sid),
          })
          recorded.push(rec)
        }
        // 2) 本次错误清单 → suspected / confirmed
        for (const m of mistakes || []) {
          if (!m || !m.type || !m.ruleId) continue
          const hard = Boolean(m.confirm) && String(m.evidence || '').trim().length > 0
          const rec = recordError(db, {
            type: String(m.type).slice(0, 40),
            ruleId: String(m.ruleId).slice(0, 40),
            severity: Number(m.severity) || 3,
            evidence: String(m.evidence || '').slice(0, 200),
            mode: hard ? 'confirm' : 'suspect',
            sourceRuleIds: [String(m.ruleId).slice(0, 40)],
            sessionId: String(sid),
          })
          recorded.push(rec)
        }
        // 3) 自动验证通过的项 → 给已有 confirmed 记录加成功 streak（转 corrected）
        for (const v of verifyList) {
          if (v && v.ok === true && v.item) {
            for (const rec of db.records) {
              const hitRule = String(rec.ruleId) === String(v.item)
                || (v.ruleId && String(rec.ruleId) === String(v.ruleId))
                || String(v.item).includes(String(rec.ruleId))
              if (hitRule && (rec.state === 'confirmed' || rec.state === 'corrected')) {
                markSuccess(db, rec.type, rec.ruleId, { frozenRuleIds })
              }
            }
          }
        }
        await saveMistakes(db)
        // 4.0) v4.1：验证失败/确认错误 → 取消本会话同规则的自动冷却豁免并记账
        try {
          const relRuleIds = closeFailedRules
          if (relRuleIds.length) {
            const removed = cancelAutoExemptions({ sessionId: String(sid), ruleIds: relRuleIds, reason: 'task-close-verify-failed' })
            if (removed.length) {
              state.ledger.append(sid, { kind: 'exemption-cancel', rules: removed.map((r) => r.ruleId), reason: 'task-close' })
            }
            // 记下失败/纠正信号并清掉旧命中窗口，避免同会话冷却窗口内马上又被自动冷却
            const nowFail = Date.now()
            for (const rid of relRuleIds) {
              const key = String(sid) + ':' + rid
              if (state.autoFailureAt instanceof Map) state.autoFailureAt.set(key, nowFail)
              if (state.autoCorrectionAt instanceof Map) state.autoCorrectionAt.set(key, nowFail)
              if (state.autoHitTimes instanceof Map) state.autoHitTimes.delete(key)
            }
          }
        } catch (e) {
          log('task-close exemption cancel failed: ' + (e && e.message ? e.message : e))
        }
        // 4.1) v4.1：verify 未通过项 / mistakes 与最近同规则命中映射 → suspected_tp（弱证据，不算 confirmed）
        try {
          const hitsList = state.lastHitsBySid instanceof Map ? (state.lastHitsBySid.get(String(sid)) || []) : []
          const takeHit = (ruleId) => {
            for (let i = hitsList.length - 1; i >= 0; i--) {
              const h = hitsList[i]
              if (!h || h.labeled) continue
              if (String(h.ruleId) === String(ruleId)) { h.labeled = true; return h }
            }
            return null
          }
          const recordSuspect = (ruleId, evidence) => {
            const h = takeHit(ruleId)
            if (h) {
              state.ledger.append('system', {
                kind: 'outcome', callId: h.callId, ruleId: h.ruleId, action: h.action,
                phase: 'verify', label: 'suspected_tp', source: 'task-close', evidenceRef: String(evidence || '').slice(0, 200),
              })
            }
          }
          const RULE_RE = /\b(G\d+|l4-[\w-]+)\b/g
          for (const v of failed) {
            const text = String(v.item || '') + ' ' + String(v.evidence || '')
            for (const m of text.matchAll(RULE_RE)) recordSuspect(m[1], v.item || text)
          }
          for (const m of mistakes || []) {
            if (m && m.ruleId) recordSuspect(String(m.ruleId).trim(), m.evidence || m.type || '')
          }
        } catch (e) {
          log('task-close outcome mapping failed: ' + (e && e.message ? e.message : e))
        }
        // 4) L4：反思结论可规则化 → 起草稿（v4.1：自动流转校验→shadow→warn；人工按钮只作覆盖入口）
        let draftInfo = null
        try {
          const cand = extractDraftCandidate(improve)
          if (cand) {
            const improveText = String(improve || '')
            const confirmedRuleIds = recorded.filter((r) => r.state === 'confirmed').map((r) => String(r.ruleId || '')).filter(Boolean)
            const confirmed = confirmedRuleIds.some((rid) => improveText.includes(rid)) ||
              recorded.some((r) => r.state === 'confirmed' && r.type && improveText.toLowerCase().includes(String(r.type).toLowerCase()))
            const contextSamples = [
              String(summary || ''),
              ...verifyList.map((v) => `${v && v.item || ''} ${v && v.ok ? 'ok' : 'fail'} ${v && v.evidence || ''}`),
              ...(mistakes || []).map((m) => `${m && m.ruleId || ''} ${m && m.type || ''} ${m && m.evidence || ''}`),
              improveText,
            ].map((s) => String(s || '').trim()).filter(Boolean).map((s) => s.slice(0, 400))
            try {
              const early = await state.ledger.readRecent(sid, 200)
              for (const e of early) if (e && e.kind === 'mutation' && e.target) contextSamples.push(String(e.target).slice(0, 300))
            } catch { /* ignore */ }
            const r = await addDraft({
              ...cand,
              destination: confirmed ? 'mistake' : '',
              provenance: { confirmed, source: 'task-close', sessionId: String(sid), verifyFailed: failed.length, mistakes: (mistakes || []).length },
              contextSamples,
              sessionId: String(sid),
            })
            draftInfo = { id: r.draft.id, duplicate: r.duplicate }
          }
        } catch (e) {
          log('L4 draft failed: ' + e.message)
        }
        const stats = { suspect: recorded.filter((r) => r.state === 'suspected').length, confirm: recorded.filter((r) => r.state === 'confirmed').length }
        // 重启续跑：任务已收尾，清掉标记
        clearTaskState()
        clearPending()
        try {
          state.taskMissNoted?.delete(String(sid))
          state.unbriefedWrites?.delete(String(sid))
        } catch { /* ignore */ }
        state.ledger.append(sid, {
          kind: 'task-close', mode, failed: failed.length,
          rules: closeFailedRules,
          failedRules: closeFailedRules,
          profile: closingTask?.profileState ? { primary: closingTask.profileState.primary, secondary: closingTask.profileState.secondary } : null,
          recorded: recorded.map((r) => ({ id: r.id, state: r.state })),
        })
        // 改动恢复检查：本会话 write/edit 过的文件里，疑似临时改动要提醒（老大要求，m04311）
        let changeHint = ''
        let suppressedHint = ''
        try {
          const events = await state.ledger.readRecent(sid, 300)
          const sup = summarizeSuppressed(events, { limit: 8 })
          if (sup.length) {
            suppressedHint = [
              '🔕 已节流/聚合告警（命中照常记账，不即时打扰）：',
              ...sup.map((s) => `  - ${s.ruleId} ×${s.count}${s.reasons.length ? '（' + s.reasons.join('/') + '）' : ''}${s.callId ? ' · 样本 ' + s.callId : ''}`),
            ].join('\n')
          }
          const muts = events.filter((e) => e.kind === 'mutation' && e.target)
          const uniq = [...new Set(muts.map((m) => String(m.target)))]
          if (uniq.length) {
            const temp = uniq.filter((p) => /(^|[\\/])_[^\\/]+$/i.test(p) || /_tmp_|_probe_|_asar_|_backup_client_/i.test(p))
            const pieces = [`本会话改过 ${uniq.length} 个文件：` + uniq.slice(0, 8).join('、') + (uniq.length > 8 ? ' …' : '')]
            if (temp.length) pieces.push(`⚠️ 疑似临时改动未清理：` + temp.join('、') + '——请确认已恢复/删除；有意保留可忽略。')
            changeHint = pieces.join('\n')
          }
        } catch (e) {
          log('change-check failed: ' + e.message)
        }
        const lines = []
        lines.push(`✅ 收尾卡（${mode}）`)
        lines.push(`改动：${summary || '（未填）'}`)
        lines.push(`自动闭环：${consumeChangeSummary() || '最近自动变更：无'}`)
        if (closeIngest && closeIngest.ingested) {
          lines.push(`🔍 独立检查回流：${closeIngest.ingested} 份（outcome ${closeIngest.outcomes}，新草稿 ${closeIngest.drafts}）`)
        }
        const passed = verifyList.filter((v) => v.ok === true).length
        lines.push(`自检：${passed}/${verifyList.length} 通过${failed.length ? '；未通过：' + failed.map((v) => v.item).join('、') : ''}`)
        if (closingTask?.profileState) {
          lines.push(`画像专属自检（${describeProfile(closingTask.profileState)}）：${profileChecks(closingTask.profileState, 6).join(' / ')}`)
        }
        try {
          const checklists = activeChecklistItems(4)
          if (checklists.length) lines.push(`✅ L4 自动启用检查项：${checklists.map((c) => c.title).join('；')}`)
        } catch { /* ignore */ }
        if (recorded.length) lines.push(`错题记录：+${stats.suspect} suspected${stats.confirm ? `，+${stats.confirm} confirmed` : ''}`)
        // 历史遗留待办计数（老大 2026-12-10 要求）：退出历史记录做成待办项计数
        try {
          const db3 = await loadMistakes()
          const openCount = db3.records.filter((r) => r.state === 'confirmed').length
          lines.push(`📋 未整改错题（confirmed）：${openCount} 项（14 天无复发自动冷归档；复查用 guard_status）`)
        } catch { /* ignore */ }
        if (draftInfo) lines.push(`L4 草稿：${draftInfo.duplicate ? '已存在' : '已起草'} ${draftInfo.id}（自动流转：校验→shadow→warn；默认干跑只记候选）`)
        if (suppressedHint) lines.push('', suppressedHint)
        if (changeHint) lines.push('', changeHint)
        // 收尾 DP 提醒（老大要求）：展示最相关的错题；复发 ≥3 次提示规则化
        try {
          const db2 = await loadMistakes()
          const dpTop = topMistakes(db2, [summary, ...recorded.map((r) => r.type)].join(' '), 3, { frozenRuleIds })
          if (dpTop.length) {
            lines.push('')
            lines.push('🔁 收尾 DP 提醒（最能预防下次出错的 3 条）：')
            for (const r of dpTop) {
              const recur = r.count >= 3 ? ` ⚠️复发×${r.count}，建议规则化` : ''
              lines.push(`  - ${describeReminder(r)}${recur}`)
            }
          }
        } catch (e) {
          log('close DP failed: ' + e.message)
        }
        try { pruneChecks(10, log) } catch { /* ignore */ }
        if (mode === 'full') {
          lines.push('')
          lines.push('反思三问：')
          lines.push('1. 这次哪里做对了？（能复用的做法）')
          lines.push('2. 哪里出了问题？（根因，不是表面）')
          lines.push('3. 能沉淀成什么规则/清单？（可执行的一条）')
          if (improve) lines.push(`结论：${improve}`)
        }
        // 分块推进提示（老大要求 2026-12-10）：别暗示任务必须一轮做完
        lines.push('')
        lines.push('🧩 如果这是分块任务：还有没做完的块就在 summary 写「下一块：…」，下一轮开工卡或重启续跑会接上。')
        lines.push(`📌 本次新增要求写进方案/大纲了吗？正式方案在记忆库 ${MEMORY_ACTIVE_DIR}，任务进度大纲在 outlines/<date>-<slug>.md，别只留在对话里。`)
        lines.push('📝 收尾前先更新方案页/进度大纲（记忆库 projects/active 的正式方案或 outlines/<date>-<slug>.md），核对目标/验收/进度有没有偏航，再回本对话；大纲没更新不要只口头答应。')
        // 独立检查（老大要求，方案 2 修订 2026-12-10）：task_close 只排队，不阻塞本轮；
        // 下一轮 task_brief 会提示 lead 用 subagent 工具派出（插件 agents.create 的 agent 不会被调度）。
        if (shouldSpawnCheck(mode, summary, verifyList, changeHint)) {
          try {
            queueCheck({ mode, summary: String(summary || ''), verify: verifyList, changeHint: changeHint ? String(changeHint).slice(0, 600) : '' }, log)
            lines.push('', '🔍 独立检查已排队（~/.dsh-agent-guard/pending-check.json）：下一轮开工卡会提示你用 subagent 工具派出，检查结论写 checks/。')
          } catch (e) {
            log('auto-check queue failed: ' + e.message)
          }
        }
        return lines.join('\n')
      } catch (e) {
        log('task_close failed: ' + e.message)
        throw e
      }
    },
  }
}

/**
 * 任务开工快照（老大要求 2026-12-09）：task_brief 时调用 rescue 快照脚本，
 * 失败静默（只记 guard.log），绝不阻塞开工。
 */
const SNAPSHOT_SCRIPT = path.join(dshHome(), 'rescue', 'snapshot.mjs')
function taskSnapshot(log, label) {
  return new Promise((resolve) => {
    try {
      if (!fs.existsSync(SNAPSHOT_SCRIPT)) {
        log('task snapshot skipped: rescue script not found at ' + SNAPSHOT_SCRIPT)
        return resolve(false)
      }
      const p = spawn(process.execPath, [SNAPSHOT_SCRIPT, '--label', '任务开工：' + label], { stdio: 'ignore', windowsHide: true })
      const timer = setTimeout(() => {
        try { p.kill() } catch { /* ignore */ }
        resolve(false)
      }, 15000)
      p.on('close', (code) => {
        clearTimeout(timer)
        log('task snapshot exit=' + code)
        resolve(code === 0)
      })
      p.on('error', (e) => {
        clearTimeout(timer)
        log('task snapshot error: ' + e.message)
        resolve(false)
      })
    } catch (e) {
      log('task snapshot failed: ' + e.message)
      resolve(false)
    }
  })
}

/**
 * 独立检查触发条件（老大要求 2026-12-10）：只在需要时派，避免每次收尾都烧 token。
 * - 只在 full 模式（高风险任务）触发
 * - 且任务描述/改动提示/自检项里出现高风险关键词（插件/发布/配置/删除/迁移/重启/快照/记忆库等）
 * 普通任务、lite 收尾一律不派。
 */
const HIGH_RISK_RE = /插件|发布|配置|删除|迁移|重启|快照|记忆库|profile|npm|git|部署|还原|恢复|故障|bug|漏洞/

/** checks 目录保留策略（补 2，2026-12-10）：只留最近 10 份，防 session 检查结论堆积。 */
export function pruneChecks(keep = 10, log = () => {}) {
  try {
    const dir = path.join(GUARD_DIR, 'checks')
    if (!fs.existsSync(dir)) return 0
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    const extra = files.length - keep
    for (let i = 0; i < extra; i++) {
      try { internalRmSync('taskguard', path.join(dir, files[i]), { force: true }) } catch { /* ignore */ }
    }
    if (extra > 0) log('checks: pruned ' + extra + ' old files (keep ' + keep + ')')
    return extra
  } catch { return 0 }
}

/** 把要派的检查存成文件（不阻塞本轮）。单槽位：已有未消费的排队会覆盖并记日志；带 24h 时效。 */
export function queueCheck(payload, log) {
  fs.mkdirSync(GUARD_DIR, { recursive: true })
  try {
    if (fs.existsSync(PENDING_CHECK_FILE)) {
      let oldMode = '?'
      try { oldMode = String(JSON.parse(fs.readFileSync(PENDING_CHECK_FILE, 'utf8').replace(/^\uFEFF/, '')).mode || '?') } catch { oldMode = 'corrupt' }
      log('queued-check: overwrite (existing pending not consumed, mode=' + oldMode + ')')
    }
  } catch { /* ignore */ }
  const now = Date.now()
  internalWriteFileSync('pending', PENDING_CHECK_FILE, JSON.stringify({ ...payload, createdAt: now, expiresAt: now + 24 * 3600 * 1000 }, null, 2), 'utf8')
  log('queued-check: pending written (mode=' + (payload?.mode || '?') + ')')
}

/**
 * 由 agent/turn-stopping 调用：若有排队的独立检查，原子取走并 spawnCheck。
 * 同一轮多个 turn-stopping 并发时，rename 成功者才执行。
 */
export async function runQueuedCheck(ctx, state, log) {
  const lock = PENDING_CHECK_FILE + '.lock'
  try {
    if (!fs.existsSync(PENDING_CHECK_FILE)) return
    internalRenameSync('pending', PENDING_CHECK_FILE, lock)
  } catch { return }
  try {
    const payload = JSON.parse(fs.readFileSync(lock, 'utf8').replace(/^\uFEFF/, ''))
    const note = await spawnCheck(ctx, state, payload, log)
    log('queued-check: dispatched (' + (payload?.mode || '?') + ') ' + (note ? 'note-ok' : 'no-note'))
  } catch (e) {
    log('queued-check failed: ' + (e && e.message ? e.message : e))
  } finally {
    try { internalRmSync('pending', lock, { force: true }) } catch { /* ignore */ }
  }
}

function shouldSpawnCheck(mode, summary, verify, changeHint) {
  if (mode !== 'full') return false
  const hay = [summary, changeHint, ...(verify || []).map((v) => v.item)].join(' ')
  return HIGH_RISK_RE.test(hay)
}

/**
 * 独立检查（老大要求 2026-12-09）：收尾后创建无上下文的新 agent，只做验收检查，
 * 结论写 ~/.dsh-agent-guard/checks/<ts>.json。失败静默（只记 guard.log），绝不阻塞 task_close。
 * 检查完成（结论落盘或超时）后自动清理：dispose 句柄、清磁盘会话目录、解除只读标记（老大 2026-12-10 要求不留痕迹）。
 */
async function spawnCheck(ctx, state, payload, log) {
  let sessionId = ''
  let handle
  try {
    // 不能用 ctx.agents：turn-stopping 钩子里的 ctx 没 inject agents，访问会抛
    // 「cannot get property "agents" without inject」；get() 不要求 inject 且安全返回 undefined。
    const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    if (!agents || typeof agents.create !== 'function') return ''
    fs.mkdirSync(path.join(GUARD_DIR, 'checks'), { recursive: true })
    const { randomUUID } = await import('node:crypto')
    sessionId = randomUUID()
    handle = await agents.create({
      sessionId,
      meta: { cwd: workspaceDir(), origin: 'subagent', delegationDepth: 1 },
    })
    if (state && state.checkAgents) state.checkAgents.add(String(sessionId))
    const stamp = Date.now()
    const checkFile = path.join(GUARD_DIR, 'checks', String(stamp) + '.json')
    const text = [
      '你是 dsh-agent-guard 的独立检查 agent。你没有任何主任务上下文，只做验收检查，不修东西、不改交付物。',
      '',
      '任务收尾信息：',
      '模式：' + payload.mode,
      '摘要：' + String(payload.summary || '').slice(0, 400),
      '六项自检：' + JSON.stringify((Array.isArray(payload.verify) ? payload.verify : []).map((v) => ({ item: v.item, ok: v.ok !== false }))).slice(0, 600),
      payload.changeHint ? '改动提示：' + String(payload.changeHint).slice(0, 400) : '',
      '',
      '请做四件事：',
      '0) 先立刻写占位文件：' + checkFile + '，内容 {"ok": null, "started": true}（先落盘，最后再覆盖成结论；保证即使中途被打断也能看出检查已启动）',
      '1) 根据摘要里的交付物/路径去实际验证是否达到验收（读文件、跑只读检查，不要凭空判断）',
      '2) 检查有没有遗留副作用或临时文件（尤其摘要里提到的路径）',
      '3) 把结论写成 JSON 文件：' + checkFile + '，格式 {"ok": true|false, "issues": ["..."], "checkedAt": "ISO"}',
      '完成后直接结束。',
    ].join('\n')
    const msg = {
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
      id: randomUUID(),
    }
    handle.agent.followup(msg)
    log('auto-check: spawned ' + sessionId)
    cleanupCheckSession(state, handle, sessionId, checkFile, log)
    return '🔍 已派出独立检查 agent（无上下文），结论写到 ~/.dsh-agent-guard/checks/。它跑完才清理痕迹（约 1~2 分钟），这段时间先别重启 DSH；两分钟后再重启就不会打断它。'
  } catch (e) {
    log('auto-check failed: ' + (e && e.message ? e.message : e))
    if (state && state.checkAgents && sessionId) state.checkAgents.delete(String(sessionId))
    if (handle) { try { await handle.dispose() } catch { /* ignore */ } }
    return ''
  }
}

/**
 * 后台清理：轮询检查结论（最多 120s）→ dispose → 删磁盘会话目录 → 解除只读标记。
 * 不 await，不阻塞 task_close；任何一步失败只记 guard.log。
 */
async function cleanupCheckSession(state, handle, sessionId, checkFile, log) {
  const deadline = Date.now() + 120000
  let written = false
  try {
    while (Date.now() < deadline) {
      await sleep(2000)
      try {
        const obj = JSON.parse(fs.readFileSync(checkFile, 'utf8'))
        if (obj && typeof obj.ok === 'boolean') { written = true; break }
      } catch { /* 占位或未写完，继续等 */ }
    }
  } catch { /* ignore */ }
  try { await handle.dispose() } catch (e) { log('auto-check dispose failed: ' + e.message) }
  if (state && state.checkAgents) state.checkAgents.delete(String(sessionId))
  // 子会话可能已持久化到 sessions/<slug>/session-<id>/，清掉磁盘痕迹（只删该会话自己的目录）
  try {
    const root = path.join(dshHome(), 'sessions')
    if (fs.existsSync(root)) {
      for (const slug of fs.readdirSync(root)) {
        const dir = path.join(root, slug, 'session-' + sessionId)
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true })
          log('auto-check: removed session dir ' + dir)
        }
      }
    }
  } catch (e) {
    log('auto-check cleanup dir failed: ' + e.message)
  }
  log('auto-check: cleaned ' + (written ? '(checks written)' : '(timeout, checks missing)'))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeStatusTool(state, log) {
  return {
    name: 'guard_status',
    description: '护栏状态（卡片页）：读最近 7 天账本与错题本，给规则统计、拦截/告警、错题权重榜、L4 规则观察进度，并刷新 ~/.dsh-agent-guard/report.md。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textOutput(),
    async execute() {
      try {
        const r = await writeReport()
        return r.text
      } catch (e) {
        log('guard_status failed: ' + e.message)
        throw e
      }
    },
  }
}

function makeClassifyTool() {
  return {
    name: 'task_classify',
    description: '只读查询当前任务画像建议（兼容旧接口）：纯代码关键词给出多标签与复杂度建议（0 token）。v9.3 每轮画像由宿主自动判定并持久化；本工具只读查询/校准，不能充当开关或重新定义任务。',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '用户这次要做什么（一句话）' },
        where: { type: 'string', description: '可选：涉及的文件/目录/插件/配置' },
        done: { type: 'string', description: '可选：怎么算完成' },
      },
      required: ['goal'],
    },
    output: textOutput(),
    async execute(args) {
      return formatClassification(classifyTask(args.goal, args.where, args.done))
    },
  }
}

export function registerTaskTools(ctx, state, log) {
  const disposers = []
  const defs = [makeBriefTool(state, log), makeCheckTool(state, log), makeCloseTool(state, log, ctx), makeStatusTool(state, log), makeClassifyTool()]
  for (const def of defs) {
    try {
      const runOriginal = def.execute.bind(def)
      def.execute = async (...args) => {
        if (!guardEnabled()) {
          return `⚠️ dsh-agent-guard 总开关已关闭（guard.json enabled=false）：${def.name} 已停用，不写账本。`
        }
        return runOriginal(...args)
      }
      disposers.push(ctx.tools.register(def))
    } catch (e) {
      log(`register ${def.name} failed: ${e.message}`)
    }
  }
  return () => {
    for (const d of disposers) {
      try { d() } catch { /* 忽略 */ }
    }
  }
}

export { weightOf, topMistakes }

/** 取当前要提醒的错题条目（冻结/豁免规则关联的错题降档移出）。 */
export function getMistakeHintItems(sessionId = '', k = 3) {
  try {
    const file = path.join(GUARD_DIR, 'mistakes.json')
    if (!fs.existsSync(file)) return []
    const db = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    const now = Date.now()
    const frozen = sessionId ? frozenRulesForSession(sessionId) : new Set()
    const shown = new Set()
    try {
      const ts = readTaskState()
      if (sessionId && ts && String(ts.sessionId || '') === String(sessionId) && Array.isArray(ts.reminders)) {
        for (const r of ts.reminders) shown.add(String(r))
      }
    } catch { /* ignore */ }
    const top = (db.records || [])
      .filter((r) => r.state === 'confirmed')
      .map((r) => ({ ...r, W: weightOf(r, now) }))
      .sort((a, b) => b.W - a.W)
      .filter((r) => {
        const ids = Array.isArray(r.sourceRuleIds) && r.sourceRuleIds.length ? r.sourceRuleIds : (r.ruleId ? [r.ruleId] : [])
        if (ids.length > 0 && frozen.size && ids.every((id) => frozen.has(id))) return false
        if (ids.length > 0 && shown.size && ids.some((id) => shown.has(String(id)))) return false
        return true
      })
      .slice(0, k)
    return top.map((m) => `${m.ruleId}(${m.type}) W=${Math.round(m.W * 10) / 10}×${m.count}${m.count >= 3 ? ' ⚠️复发' : ''}`)
  } catch {
    return []
  }
}

/** 环境速查里常驻的错题 Top-3（每轮都显示，开工先看；同步读 mistakes.json，读失败返回空串）。 */
export function renderMistakeHint(sessionId = '') {
  try {
    const items = getMistakeHintItems(sessionId, 3)
    return items.length ? formatMistakeHint(items) : ''
  } catch {
    return ''
  }
}
