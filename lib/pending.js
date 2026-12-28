// 重启续跑：pending-task 标记（方案附录五）。
// - task_brief 成功 → 记 task-state.json（当前未收尾任务）
// - restart_dsh 前 → task-state.json 提升为 pending-task.json（带 2h 过期）
// - 环境速查渲染 → 读即删 pending-task.json，提示「上次未完成任务」一次
// - task_close → 清 task-state.json / pending-task.json
import fsSync from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { GUARD_DIR, TASK_STATE_FILE as TASK_STATE_PATH, PENDING_TASK_FILE, GUARD_INSTANCE_FILE } from './paths.js'
import { internalWriteFileSync, internalRmSync } from './internal-capability.js'

export const TASK_STATE_FILE = TASK_STATE_PATH
export const PENDING_FILE = PENDING_TASK_FILE
export const EXPIRE_MS = 2 * 60 * 60 * 1000
// 自动续跑次数上限：同一未收尾任务被续跑超过 3 次就停（防反复重启造成无限续跑刷屏）；
// task_close 会清 task-state，attempts 随之归零。
export const MAX_ATTEMPTS = 3
// task_brief 开工卡的有效期：超过 24 小时（跨天）自动作废，避免旧任务一直占着
// 「当前任务」并挡住重启兜底续跑。0.7.4：只有重新调用 task_brief 才续期；
// 每轮画像更新/重启提升刷新 updatedAt 不延长有效期（过期只看 startedAt）。
export const TASK_STATE_MAX_AGE_MS = 24 * 60 * 60 * 1000
// 0.7.7：任务卡漏判阈值（只用于提示/记 miss，不拦工具）。
export const TASK_CHECK_OVERDUE_MS = 30 * 60 * 1000
export const TASK_CLOSE_OVERDUE_MS = 2 * 60 * 60 * 1000
// 0.7.7：同一会话连续「没有卡」的写操作达到这个次数后，按复杂任务拦（不再只靠路径关键词）。
export const TASK_UNBRIEFED_WRITE_LIMIT = 2

function safeRead(file) {
  try {
    const raw = fsSync.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function safeWrite(file, obj) {
  try {
    fsSync.mkdirSync(path.dirname(file), { recursive: true })
    internalWriteFileSync('pending', file, JSON.stringify(obj, null, 2), 'utf8')
  } catch {
    /* 静默：标记是附加能力，失败不阻塞主流程 */
  }
}

function safeDelete(file) {
  try {
    internalRmSync('pending', file, { force: true })
  } catch {
    /* 文件不存在也 OK */
  }
}

function hhmm(ts) {
  try {
    const d = new Date(Number(ts) || Date.now())
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  } catch {
    return '?'
  }
}

/** 读当前任务标记（task_brief 写入、task_close 清除）；用于开工前检查上一个任务是否没收尾。 */
export function isTaskStateStale(t, now = Date.now()) {
  if (!t || !t.goal) return true
  // 0.7.4：锚定 task_brief 写卡时间（startedAt），不能看 updatedAt——
  // 每轮画像更新 / 重启提升都会刷新 updatedAt，按它判断会让旧卡永不过期。
  const touched = Number(t.startedAt ?? t.createdAt ?? 0)
  if (!Number.isFinite(touched) || touched <= 0) return true
  return now - touched > TASK_STATE_MAX_AGE_MS
}

export function readTaskState(now = Date.now()) {
  const t = safeRead(TASK_STATE_FILE)
  if (!t) return null
  if (isTaskStateStale(t, now)) {
    safeDelete(TASK_STATE_FILE)
    return null
  }
  return t
}

export const TASK_BRIEF_GATE_TOOLS = new Set(['write', 'edit', 'apply_patch'])
export const TASK_BRIEF_GATE_REASON = 'dsh-agent-guard 开工闸：这个写操作看起来是复杂任务（命中插件/代码路径、多文件或连续多次写入），但本会话没有有效的 task_brief 开工卡（或卡片已过期/不是本会话的）。先 task_brief 写清 goal/where/done/existing 再改文件；轻量任务和聊天不受此闸限制。'

// 0.7.8：shell 工具也可能写文件；只对「看起来要写」的调用纳管，纯读放行。
export const SHELL_TOOL_NAMES = new Set(['pwsh', 'powershell', 'bash', 'sh', 'shell', 'cmd', 'exec', 'execute', 'run', 'run_code'])
const SHELL_WRITE_PATTERNS = [
  /\b(?:Set-Content|Add-Content|Clear-Content|Out-File|Tee-Object|Export-Csv|Export-Clixml|Compress-Archive|Expand-Archive|Set-ItemProperty|New-ItemProperty|Remove-ItemProperty)\b/i,
  /\b(?:Set-Item|New-Item|Remove-Item|Rename-Item|Move-Item|Copy-Item|Clear-Item|Unblock-File)\b/i,
  /\b(?:rm|rmdir|del|erase|mv|cp|touch|mkdir|chmod|chown|tee|ln)\b/i,
  /\bsed\s+-i\b/i,
  /\bgit\s+(?:apply|checkout|restore|reset|clean|commit|push|pull|merge|rebase|stash|cherry-pick|revert)\b/i,
  /\b(?:npm|pnpm|yarn)\s+(?:install|add|remove|uninstall|publish|version|pack|link|unlink|update|upgrade|ci|exec|dlx)\b/i,
  /\b(?:pip|pip3)\s+install\b/i,
  /\b(?:robocopy|xcopy)\b/i,
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|renameSync|rename|rmSync|unlinkSync|unlink|copyFileSync|copyFile|mkdirSync|mkdir|rmdirSync|rmdir|truncateSync)\b/,
  /\[(?:System\.)?IO\.(?:File|Directory)\]::(?:Write|Append|Copy|Move|Delete|Create)/i,
  /\b(?:WriteAllText|WriteAllBytes|WriteAllLines|AppendAllText|CreateDirectory)\b/,
  /\.(?:write_text|write_bytes|write)\s*\(/,
]

function shellTextOf(exec) {
  const args = exec && exec.arguments
  if (!args) return ''
  if (typeof args === 'string') return args
  const out = []
  for (const key of ['command', 'code', 'script', 'input', 'cmd']) {
    if (typeof args[key] === 'string' && args[key]) out.push(args[key])
  }
  if (Array.isArray(args.args)) out.push(args.args.map(String).join(' '))
  if (!out.length) {
    try { out.push(JSON.stringify(args)) } catch { /* ignore */ }
  }
  return out.join('\n')
}

/** 0.7.8：pwsh/run_code 等 shell 工具的命令文本里是否有明显的写操作（重定向/Set-Content/Remove-Item/git apply 等）。纯读返回 false。 */
export function looksLikeShellWriteExec(exec) {
  if (!exec || !SHELL_TOOL_NAMES.has(exec.name)) return false
  const text = shellTextOf(exec)
  if (!text) return false
  for (const re of SHELL_WRITE_PATTERNS) if (re.test(text)) return true
  if (/(?:^|[^<>=!\-\w])>{1,2}\s*(?!\d+(?:\s|$))[^\s>]/.test(text)) return true
  return false
}

/** 0.7.7：按调用本身判断「看起来复杂」——只用于没有 task_brief 时的开工硬闸。
 *  轻量编辑（普通 md/txt、小内容）不拦；插件/配置/代码路径、多文件 patch、大段写入或连续第 3 次无卡写入才拦。 */
export function looksComplexExec(exec) {
  if (!exec) return false
  if (SHELL_TOOL_NAMES.has(exec.name)) return looksLikeShellWriteExec(exec)
  if (!TASK_BRIEF_GATE_TOOLS.has(exec.name)) return false
  const args = exec.arguments || {}
  const paths = [args.file_path, args.path, args.target, ...(Array.isArray(args.targets) ? args.targets : [])]
    .filter((v) => typeof v === 'string' && v)
    .join(' ')
  const content = String(args.content ?? args.new_string ?? args.patch ?? args.input ?? '')
  if (/(?:^|[\\/])\.dsh(?:[\\/]|$)|(?:^|[\\/])(?:plugins?|dsh-agent-guard|dsh-housekeeper|node_modules)(?:[\\/]|$)|(?:^|[\\/])cordis(?:\.patch)?\.ya?ml$/i.test(paths)) return true
  if (/\.(?:m?[jt]sx?|cjs|mjs|py|ps1|sh|bash|bat|cmd|json|ya?ml|toml|ini|conf|cfg|rs|go|java|kt|swift|c|cc|cpp|hpp|cs|rb|php|vue|svelte|html?|css|scss|sql|patch|diff)$/i.test(paths.trim())) return true
  if (exec.name === 'apply_patch' && (content.match(/^\*\*\* (?:Add|Update|Delete) File:/gm) || []).length > 1) return true
  if (content.length > 2000) return true
  return false
}

/** 0.7.7 开工闸：绑会话的 task-state；没有卡时只拦「看起来复杂」的写操作。
 *  sessionId 省略（老测试）时只检查 task_brief 是否存在。 */
export function taskBriefGate(toolName, sessionId = '', { complex = false, shellWrite = false } = {}) {
  if (!TASK_BRIEF_GATE_TOOLS.has(toolName) && !shellWrite) return null
  const ts = readTaskState()
  if (ts && ts.goal) {
    if (sessionId && (!ts.sessionId || String(ts.sessionId) !== String(sessionId))) {
      // 别的会话的卡不算本会话的卡；轻量写仍放行，避免跨会话互相挡。
      return complex ? 'dsh-agent-guard 开工闸：这张 task_brief 不是当前会话的（或没有会话归属）。先在本会话 task_brief 写清 goal/where/done/existing 再改文件。' : null
    }
    return null
  }
  if (complex) return TASK_BRIEF_GATE_REASON
  return null
}

/** task_brief 成功时记当前任务（覆盖写）。
 *  同一任务（重启续跑轮重写）保留 attempts；新任务清零（否则旧任务的续跑次数会带进新任务）。 */
export function writeTaskState(task) {
  const old = readTaskState()
  const same = old && String(old.goal) === String(task.goal)
  const now = Date.now()
  safeWrite(TASK_STATE_FILE, { ...task, attempts: same ? (Number(old.attempts) || 0) : 0, startedAt: now, updatedAt: now })
}

/** v4.3 P0：每轮画像重评只更新 roundProfileState，不改 task_brief 确认的 profileState，
 *  也不动 startedAt/attempts（避免破坏续跑链）；updatedAt 仅作诊断，不再影响过期判定（0.7.4）。 */
export function updateTaskRoundProfile(roundProfileState) {
  const old = readTaskState()
  if (!old || !old.goal) return false
  safeWrite(TASK_STATE_FILE, { ...old, roundProfileState, updatedAt: Date.now() })
  return true
}

/** task_close 时清当前任务。 */
export function clearTaskState() {
  safeDelete(TASK_STATE_FILE)
}

/** 0.7.7：task_check 调过就给任务卡盖一个「最近检查」时间戳，供漏判扫描用。 */
export function markTaskChecked(now = Date.now()) {
  const t = readTaskState(now)
  if (!t || !t.goal) return false
  safeWrite(TASK_STATE_FILE, { ...t, lastCheckAt: now })
  return true
}

/** 0.7.7：用 guard 进程自己的起点判断这是不是新进程（每次 DSH 重启都会变）。
 *  代替只有 restart_dsh 工具才能触发自动续跑的老写法；任何重启都会在这里发现。 */
export function isNewGuardProcess() {
  try {
    const now = Date.now()
    const prev = safeRead(GUARD_INSTANCE_FILE)
    const cur = { pid: process.pid, startedAt: Math.round(now - process.uptime() * 1000) }
    safeWrite(GUARD_INSTANCE_FILE, cur)
    if (!prev) return true
    return Number(prev.pid) !== cur.pid || Math.abs(Number(prev.startedAt || 0) - cur.startedAt) > 2000
  } catch {
    return false
  }
}

/** 重启前：未收尾任务提升为 pending 标记（2h 过期）。返回是否生成。
 *  同一任务续跑次数记在 task-state.attempts 里，超过 MAX_ATTEMPTS 不再写 pending（防反复重启刷屏）。 */
export function promoteOnRestart() {
  const t = readTaskState()
  if (!t || !t.goal) return false
  const attempts = (Number(t.attempts) || 0) + 1
  safeWrite(TASK_STATE_FILE, { ...t, attempts, updatedAt: Date.now() })
  if (attempts > MAX_ATTEMPTS) {
    safeDelete(PENDING_FILE)
    return false
  }
  safeWrite(PENDING_FILE, { ...t, attempts, expiresAt: Date.now() + EXPIRE_MS })
  return true
}

/**
 * 兜底：重启前若没有正式任务标记（task-state / pending 都不存在），但账本显示
 * 最近 15 分钟有 write/edit 改动，就自动写一个 pending——保证「任务没完成就重启」
 * 时重启后仍会自动续跑（不依赖 task_brief 是否记得调）。
 */
export function writeFallbackPending(exec, log = () => {}) {
  try {
    // 旧 task-state 过期（跨天）要按“没有任务标记”处理；过期 pending 也会在这里被清掉。
    if (readTaskState() || readPending()) return
    const sid = String(exec?.agent?.id || '')
    if (!sid) return
    const file = path.join(GUARD_DIR, 'ledger', sid + '.events.jsonl')
    if (!fsSync.existsSync(file)) return
    const lines = fsSync.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-60)
    const cutoff = Date.now() - 15 * 60 * 1000
    const targets = []
    for (const line of lines) {
      let e
      try { e = JSON.parse(line) } catch { continue }
      if (!e || !(e.t > cutoff)) continue
      // 账本里文件改动记的是 kind:'mutation'（index.js 107 行），兼容 write/edit
      if (e.kind !== 'mutation' && e.kind !== 'write' && e.kind !== 'edit') continue
      const t = Array.isArray(e.target) ? e.target : (typeof e.target === 'string' ? [e.target] : [])
      targets.push(...t)
    }
    if (!targets.length) return
    const uniq = [...new Set(targets)].slice(0, 3)
    const now = Date.now()
    const fallback = {
      goal: '重启前有未收尾的改动（自动记录，请确认是否继续）',
      where: uniq.join('、'),
      done: '确认改动已完成并收尾',
      sessionId: sid,
      attempts: 1,
      createdAt: now,
      startedAt: now,
      updatedAt: now,
    }
    // 同时记 task-state：后续每次重启 promoteOnRestart 才能累计 attempts（到上限停）。
    safeWrite(TASK_STATE_FILE, fallback)
    safeWrite(PENDING_FILE, { ...fallback, expiresAt: now + EXPIRE_MS })
    log('promote: fallback pending written (ledger-based)')
  } catch (err) {
    log('promote: fallback skipped (' + (err?.message || 'error') + ')')
  }
}

/** 环境速查渲染时消费：读即删，返回提示文本（无标记 / 无副作用时返回空串）。 */
export function consumePending() {
  const p = safeRead(PENDING_FILE)
  if (!p) return ''
  safeDelete(PENDING_FILE)
  if (p.expiresAt && Date.now() > Number(p.expiresAt)) {
    return `上次未完成任务已过期：${String(p.goal).slice(0, 120)}（开始 ${hhmm(p.startedAt)}）——要归档吗？`
  }
  return `上次未完成任务：${String(p.goal).slice(0, 120)}（开始 ${hhmm(p.startedAt)}）。先 task_check 对账再接着干；用户先发消息时先问「要接着吗」，不自动开跑。`
}

/** 清 pending 标记（task_close 用）。 */
export function clearPending() {
  safeDelete(PENDING_FILE)
}

/**
 * 环境速查专用：只读提示文本，不删 pending（删除交给 installAutoContinue 的 wake）。
 * 过期标记会被清掉并返回空。这样自动续跑与速查提示不会互相抢占。
 */
export function peekPending() {
  const p = safeRead(PENDING_FILE)
  if (!p) return ''
  if (p.expiresAt && Date.now() > Number(p.expiresAt)) {
    safeDelete(PENDING_FILE)
    return `上次未完成任务已过期：${String(p.goal).slice(0, 120)}（开始 ${hhmm(p.startedAt)}）——要归档吗？`
  }
  return `上次未完成任务：${String(p.goal).slice(0, 120)}（开始 ${hhmm(p.startedAt)}）。先 task_check 对账再接着干；用户先发消息时先问「要接着吗」，不自动开跑。`
}

// ── 重启自动续跑（方案附录五升级）：boot 后等工具集就绪，再向原会话注入「继续」并唤醒 agent ──
// 1) 读 pending-task.json（等 QQ 插件/会话恢复）
// 2) 等工具集就绪（重启过渡期工具注册晚于插件启动；未就绪就注入会出现「续跑轮工具缺失」）
// 3) ctx.agents.get(sessionId) 有 → agent.followup(构造的 UserMessage) → 删 pending
// 4) 没有 → 监听 agent/created，等原会话恢复后唤醒；180s 超时放弃（pending 保留）
// 注：guard 插件不能 import '@deepseek-ai/dsh-llm'，UserMessage 直接按契约构造（QQ 插件同款）。

const TOOLS_TIMEOUT_MS = 180000

/** 工具集是否已就绪：按 DSH 当前 tools 服务契约用 getAll() 取可见工具（防续跑轮撞上工具缺失）。 */
export function toolsReady(ctx) {
  try {
    const tools = ctx.tools || (typeof ctx.get === 'function' ? ctx.get('tools') : undefined)
    if (!tools || typeof tools.getAll !== 'function') return false
    const list = tools.getAll()
    if (!Array.isArray(list)) return false
    const names = new Set(list.map((s) => s && s.name))
    // PTC 模式下模型只直接看到 run_code；原生模式用可见工具数量/核心工具判断。
    if (names.has('run_code')) return true
    if (list.length >= 20) return true
    if (list.length < 12) return false
    return names.has('pwsh') && names.has('read') && names.has('write')
  } catch {
    return false
  }
}

/**
 * agent 自己的工具集是否就绪：getAll(agent) 按 scoped 视图返回该会话可见的工具。
 * 重启过渡期会出现「全局工具已就绪但 agent 自身工具集仍缺」的窗口，必须用这条判。
 */
export function agentToolsReady(ctx, agent) {
  try {
    const tools = ctx.tools || (typeof ctx.get === 'function' ? ctx.get('tools') : undefined)
    if (!tools || typeof tools.getAll !== 'function') return false
    const list = tools.getAll(agent)
    if (!Array.isArray(list) || list.length === 0) return false
    const names = new Set(list.map((s) => s && s.name))
    return names.has('run_code') || (names.has('pwsh') && names.has('read') && names.has('write'))
  } catch {
    return false
  }
}

/** DSH 0.4 的 resume 需要 agent setup：先装模型选择提示，再 mount 会话的 preset。
 *  guard 插件不能静态 import '@deepseek-ai/dsh-agent'（依赖边界），这里动态尝试；拿不到就跳过。 */
async function loadInstallModelSelectionDefault() {
  try {
    const mod = await import('@deepseek-ai/dsh-agent')
    return typeof mod?.installModelSelection === 'function' ? mod.installModelSelection : null
  } catch {
    return null
  }
}

/** 0.7.4：从会话持久化 header 读 agentPreset（0.4）；读不到时试 sessionQuery，最后交回 undefined 走默认预设。 */
async function readSessionAgentPreset(get, sessionId) {
  const persistence = get('sessionPersistence')
  if (persistence && typeof persistence.stat === 'function') {
    try {
      const info = await persistence.stat(sessionId)
      if (info?.header) return info.header.agentPreset ?? undefined
    } catch {
      /* 继续尝试 sessionQuery */
    }
  }
  const query = get('sessionQuery')
  if (query && typeof query.observeSession === 'function') {
    let observation = null
    try {
      observation = await query.observeSession(sessionId)
      if (observation) {
        return observation.header?.agentPreset ?? observation.projections?.values?.agentPreset ?? undefined
      }
    } catch {
      /* 读不到就用默认预设解析 */
    } finally {
      try {
        if (observation && typeof observation[Symbol.asyncDispose] === 'function') await observation[Symbol.asyncDispose]()
        else if (observation && typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
      } catch {
        /* ignore */
      }
    }
  }
  return undefined
}

/**
 * 0.7.4：按 DSH 0.4 session controller 的做法构造 agents.resume() 参数。
 * - 有 agentPresets 服务：读会话 agentPreset → presets.resolve → setup 里 installModelSelection + presets.mount；
 * - 解析不到 preset 返回 null（调用方不 resume，避免留下没有内置工具的 live agent）；
 * - 旧 DSH 没有 agentPresets 服务：只传 resumeSessionId，保持旧行为不炸。
 */
export async function buildResumeRequest(ctx, sessionId, log = () => {}) {
  const get = (name) => {
    try {
      return ctx && typeof ctx.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }
  const request = { resumeSessionId: sessionId }
  const defaults = get('agentDefaultModel')
  if (defaults && typeof defaults.currentSelection === 'function') {
    // 与 controller agentOptions() 同款：getter 动态读取当前默认选择
    request.agentOptions = {
      get provider() { return defaults.currentSelection().provider },
      get model() { return defaults.currentSelection().model },
      get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
    }
  }
  const presets = get('agentPresets')
  if (!presets) return request
  if (typeof presets.resolve !== 'function' || typeof presets.mount !== 'function') {
    log('auto-continue: agentPresets 服务不完整，跳过 preset setup（按旧方式 resume）')
    return request
  }
  const agentPreset = await readSessionAgentPreset(get, sessionId)
  let resolvedId = null
  try {
    const resolved = await presets.resolve(agentPreset ?? undefined)
    resolvedId = resolved?.id ?? null
  } catch (e) {
    log('auto-continue: preset resolve failed: ' + (e?.message || 'error'))
    return null
  }
  if (!resolvedId) {
    log('auto-continue: preset resolve returned no id（不 resume）')
    return null
  }
  const loadInstallModelSelection = typeof ctx.loadInstallModelSelection === 'function'
    ? ctx.loadInstallModelSelection
    : loadInstallModelSelectionDefault
  request.setup = async (agentCtx) => {
    try {
      const install = await loadInstallModelSelection()
      if (typeof install === 'function') install(agentCtx)
    } catch (e) {
      log('auto-continue: installModelSelection skipped: ' + (e?.message || 'error'))
    }
    await presets.mount(agentCtx, resolvedId)
  }
  log('auto-continue: resume preset=' + resolvedId + '（原记录=' + String(agentPreset ?? '默认') + '）')
  return request
}

/** 诊断用：打印 tools 服务两种取法的工具数（一次性）。 */
function probeTools(ctx) {
  const out = []
  try {
    const a = ctx.get('tools')
    out.push('get=' + (a && typeof a.getAll === 'function' ? a.getAll().length : 'none'))
  } catch (e) { out.push('getERR=' + String(e.message).slice(0, 40)) }
  try {
    const b = ctx.tools
    out.push('prop=' + (b && typeof b.getAll === 'function' ? b.getAll().length : 'none'))
  } catch (e) { out.push('propERR=' + String(e.message).slice(0, 40)) }
  return out.join(' ')
}

/** 读 pending（不删）；过期自动清掉并返回 null。 */
export function readPending() {
  const p = safeRead(PENDING_FILE)
  if (!p) return null
  if (p.expiresAt && Date.now() > Number(p.expiresAt)) {
    safeDelete(PENDING_FILE)
    return null
  }
  return p
}

function buildContinueMessage(task) {
  const text = [
    '（dsh-agent-guard 自动续跑）上一次任务没收尾，请接着做完：',
    `目标：${String(task.goal ?? '').slice(0, 200)}`,
    `位置：${String(task.where ?? '').slice(0, 200)}`,
    `验收：${String(task.done ?? '').slice(0, 200)}`,
    '开工前先 task_check 对账，确认没有遗留副作用；完成后记得 task_close 收尾，并按当前会话场景把结果回给用户（QQ 会话直接回复即可，不用额外推送）。',
  ].join('\n')
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
    id: randomUUID(),
  }
}

/** 安装自动续跑。幂等；失败静默只记日志。tickMs/resumeDelayMs 仅供测试提速。 */
export function installAutoContinue(ctx, log, { tickMs = 800, resumeDelayMs = 3000 } = {}) {
  /** @type {object | null} */
  let pending = readPending()
  /** resume() 返回、但还没注册进 agents.get 的会话句柄（等工具就绪后再 wake）。 */
  let resumedAgent = null
  log('auto-continue: install (pending=' + (pending ? 'present' : 'none') + ')')
  if (!pending) return
  log(`auto-continue: pending「${String(pending.goal ?? '').slice(0, 60)}」→ wait tools ready`)

  const startedAt = Date.now()
  let offCreated = null
  let offTools = null
  const timers = []
  const clearAll = () => {
    for (const t of timers.splice(0)) {
      clearTimeout(t)
      clearInterval(t)
    }
    if (offCreated) { try { offCreated() } catch { /* ignore */ } offCreated = null }
    if (offTools) { try { offTools() } catch { /* ignore */ } offTools = null }
  }
  const finish = (reason) => {
    if (!pending) { clearAll(); return }
    log('auto-continue: ' + reason)
    clearAll()
  }
  const wake = (agent) => {
    if (!pending) return
    // 重启恢复期插件工具是逐个注册进会话的：等 agent 自己的工具表齐全再注入，
    // 否则续跑轮会拿到残缺工具集（unknown tool）。
    if (!agentToolsReady(ctx, agent)) {
      log('auto-continue: agent tools not ready（' + String(agent?.id ?? '') + '），继续等')
      return
    }
    if (Number(pending.attempts) > MAX_ATTEMPTS) {
      safeDelete(PENDING_FILE)
      log('auto-continue: attempts exceeded (' + String(pending.attempts) + ')，停止续跑')
      pending = null
      finish('attempts-exceeded')
      return
    }
    // 已被环境速查消费（用户先发了消息）→ 不再重复注入
    if (!fsSync.existsSync(PENDING_FILE)) {
      log('auto-continue: pending already consumed')
      pending = null
      finish('consumed')
      return
    }
    try {
      agent.followup(buildContinueMessage(pending))
      safeDelete(PENDING_FILE)
      log(`auto-continue: followup sent to ${agent.id}（${String(pending.goal ?? '').slice(0, 60)}）`)
      pending = null
      finish('done')
    } catch (e) {
      log('auto-continue: followup failed: ' + e.message)
      finish('error')
    }
  }
  // 工具集稳定判定：重启恢复期全局工具是分阶段注入的（先从插件工具的子集开始，再补全局工具），
  // 数量连续两次 tick 不变 + 含核心工具，才认为「重建完成」，此时注入才拿得到完整工具集。
  const stable = { last: -1, n: 0 }
  let notReadyLogged = false
  const toolCount = () => {
    try {
      const tools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools
      return tools && typeof tools.getAll === 'function' ? (tools.getAll()?.length ?? 0) : 0
    } catch {
      return 0
    }
  }
  const tryNow = async (reason, ready) => {
    if (!pending) return
    if (!ready) {
      if (!notReadyLogged) { log('auto-continue: tools not ready（' + reason + '）'); notReadyLogged = true }
      return
    }
    notReadyLogged = false
    try {
      const agents = ctx.agents
      if (agents && typeof agents.get === 'function') {
        const agent = agents.get(pending.sessionId) || resumedAgent
        if (agent) { wake(agent); return }
      }
      // 会话重启后不会自动恢复：等 3s 仍无活跃 agent 就主动 resume（只试一次），再等工具就绪
      // 注意：resume 后不能立即注入——此时插件工具还在逐个注册，会话拿到的工具集可能残缺；
      // resume 只负责把会话拉起来，等下一次 tick 过 agentToolsReady 再 wake。
      if (!pending.resumeTried && agents && typeof agents.resume === 'function' && Date.now() - startedAt > resumeDelayMs) {
        pending.resumeTried = true
        // wake() 可能由另一个 tick 在 resume 的 await 期间消费 pending 并置 null，先记住 id
        const resumeSessionId = pending.sessionId
        log('auto-continue: resume ' + resumeSessionId + '（无活跃 agent，尝试恢复会话）')
        try {
          const request = await buildResumeRequest(ctx, resumeSessionId, log)
          if (!request) {
            log('auto-continue: resume skipped（preset 解析失败，不留下无 preset 的 agent）')
            return
          }
          const handle = await agents.resume(request)
          if (handle?.agent) {
            resumedAgent = handle.agent
            log('auto-continue: resumed ' + resumeSessionId + '，等待工具就绪')
          }
        } catch (e) {
          log('auto-continue: resume failed: ' + e.message + ' | stack: ' + String((e && e.stack) || '').replace(/\s+/g, ' ').slice(0, 700))
        }
        return
      }
      // 兜底：等会话被其他路径恢复（QQ 插件 getOrCreate / GUI 打开）
      if (!offCreated) {
        offCreated = ctx.on('agent/created', (arg) => {
          const agent = arg?.agent
          if (pending && agent && agent.id === pending.sessionId) wake(agent)
        })
      }
    } catch (e) {
      log('auto-continue: tryNow failed: ' + e.message)
    }
  }
  let probed = false
  const tick = () => {
    if (!pending) return
    if (!probed) { probed = true; log('auto-continue: probe ' + probeTools(ctx)) }
    if (Date.now() > startedAt + TOOLS_TIMEOUT_MS) {
      log('auto-continue: wait timeout (tools/agents), pending kept')
      finish('timeout')
      return
    }
    const cur = toolCount()
    if (cur === stable.last) stable.n += 1
    else { stable.last = cur; stable.n = 0 }
    tryNow('tick', stable.n >= 2 && toolsReady(ctx)).catch(() => {})
  }
  try {
    // 工具注册变化时立即检查（不必等下一个 tick）
    offTools = ctx.on('tools/change', () => tick())
  } catch (e) {
    log('auto-continue: listen tools/change failed: ' + e.message)
  }
  const timer = setInterval(tick, tickMs)
  timer.unref?.()
  timers.push(timer)
}
