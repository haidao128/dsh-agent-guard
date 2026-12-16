// 判定核心（v9.3）：工具调用 → 视图 → 硬闸/规则集/快照需求 → 决策。
// - 硬闸 G1/G12/G13 的判定逻辑与触发判据写死在本文件（hardGuard），不依赖 rules.json 覆盖；
//   rules.js 的 builtin 只存元数据/文案并带 hard:true。
// - 总开关（guard.json.enabled）保持 v8 行为：可关全部规则判定（含硬闸），关闭时所有钩子放行。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  HOME, GUARD_DIR, RULES_FILE, COUNTS_FILE, GUARD_CONFIG, QQBOT_WORKSPACE, RULES_L4_FILE,
  AUTONOMY_FILE,
  dshHome, normPath, under, expandEnv, matchProtected, matchGuardedDelete, matchSoftDelete,
  matchProtectedWrite, protectedPaths, isProjectGuardConfig, guardControlFiles,
} from './paths.js'
import {
  BUILTIN_RULES, BUILTIN_BY_ID, effectiveAction, loadRulesConfig, detectEnvPacks, readGuardSettings,
} from './rules.js'
import { collectSnapshotTargets, snapshotImportant } from './snapshot.js'
import { evaluateCustomRules } from './custom-rules.js'

/** 护栏总开关：~/.dsh-agent-guard/guard.json 的 enabled（false=关闭；mtime 缓存，改文件即时生效）。 */
let enabledCache = { mtimeMs: 0, value: true }
export function guardEnabled() {
  try {
    const st = fs.statSync(GUARD_CONFIG)
    if (st.mtimeMs !== enabledCache.mtimeMs) {
      const cfg = JSON.parse(fs.readFileSync(GUARD_CONFIG, 'utf8').replace(/^\uFEFF/, ''))
      enabledCache = { mtimeMs: st.mtimeMs, value: cfg.enabled !== false }
    }
  } catch {
    // 文件不存在或损坏：默认开启（fail-safe：护栏宁可多管）
  }
  return enabledCache.value
}

/** 兼容 v8 的 RULES 导出（元数据来自 rules.js builtin）。 */
export const RULES = Object.fromEntries(BUILTIN_RULES.map((r) => [r.id, { title: r.title, action: r.action, severity: r.severityNum }]))

/** 会话 id：与 tools/pre-execute、tools/result 用同一口径（先 header.id 再 session.id）。 */
export function sessionIdOf(exec) {
  return exec?.agent?.session?.header?.id ?? exec?.agent?.session?.id ?? 'unknown'
}

/**
 * v4.1 自动策略层（autonomy.json.policy）：人类 rules.json 覆盖 > 自动层 > 内置默认。
 * 同步读 + mtime 缓存；只返回已应用（applied:true）且动作合法的规则 → 动作 map。
 */
let autoPolicyCache = { mtimeMs: -1, map: {} }
export function loadAutoPolicySync() {
  try {
    const st = fs.statSync(AUTONOMY_FILE)
    if (st.mtimeMs !== autoPolicyCache.mtimeMs) {
      const raw = JSON.parse(fs.readFileSync(AUTONOMY_FILE, 'utf8').replace(/^\uFEFF/, ''))
      const map = {}
      for (const [id, entry] of Object.entries(raw?.policy || {})) {
        const meta = BUILTIN_BY_ID[id]
        if (!meta || meta.hard || meta.action === 'snapshot') continue
        const action = entry?.action
        if (entry?.applied === false) continue
        if (['off', 'shadow', 'warn', 'block'].includes(action)) map[id] = action
      }
      autoPolicyCache = { mtimeMs: st.mtimeMs, map }
    }
  } catch {
    autoPolicyCache = { mtimeMs: -1, map: {} }
  }
  return autoPolicyCache.map
}

/** 清除自动策略缓存（测试/写入后）。 */
export function resetAutoPolicyCache() {
  autoPolicyCache = { mtimeMs: -1, map: {} }
  l4Cache = { mtimeMs: 0, rules: [] }
}

const COMMAND_TOOLS = new Set(['bash', 'pwsh', 'shell', 'execute', 'exec', 'run'])
const SEND_TOOLS = new Set(['qqbot_send_file', 'send_file', 'send', 'upload'])
const DELETE_RE = /(^|[;&|]\s*)(rm|rmdir|del|erase|Remove-Item|rd|ri)\b/i
const WRITE_RE = /(^|[;&|]\s*)(Set-Content|Out-File|Add-Content|New-Item|Copy-Item|Move-Item|Rename-Item|tee)\b/i
const CRED_RE = [
  /\bsk-[A-Za-z0-9]{16,}/i,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/i,
  /api[_-]?key\s*[=:]\s*[A-Za-z0-9._-]{12,}/i,
  /appsecret\s*[=:]\s*[A-Za-z0-9]{12,}/i,
  /\bmcp_[a-z0-9]{16,}/i,
]
const CRED_PLACEHOLDER_RE = /(?:placeholder|example|sample|dummy|redacted|changeme|change_me|your[_-])/i
const PUBLISH_CMD_RE = /(^|[;&|()\n])\s*(?:&\s*)?(?:npx\s+)?(npm|pnpm|yarn)(?:\.cmd)?\s+publish\b/i
const RESTART_CMD_RE = /(^|[;&|()\n])\s*(?:&\s*)?(?:restart[_\s-]+dsh|dsh\s+restart)\b/i
const RELEASE_CMD_RE = /(^|[;&|()\n])\s*(?:&\s*)?(?:(?:npx\s+)?(?:npm|pnpm|yarn)(?:\.cmd)?\s+publish\b|git\s+tag\s+v\d|git\s+push\b[^\n;&|]*\bv\d+\.\d+\.\d+)/i
const KEY_EXT = new Set(['.md', '.json', '.yaml', '.yml', '.ps1', '.mjs', '.js', '.ts', '.sh', '.bat', '.cmd', '.toml', '.env', '.config'])
const SENSITIVE_BASENAMES = new Set([
  '.env', '.env.local', '.env.production', '.npmrc', '.netrc', 'id_rsa', 'id_ed25519',
  'credentials', 'credentials.json', 'secrets.json', 'secrets.yaml', 'secrets.yml',
])
const SENSITIVE_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.kdbx'])

function isKeyFile(p) {
  const ext = path.extname(normPath(p))
  return KEY_EXT.has(ext)
}

export function isTmpPath(p) {
  const n = normPath(p)
  return /\/(tmp|temp|node_modules)\//.test(n) || /\.(tmp|log)$/.test(n)
}

/** 去掉引号内文本与注释后的命令，只用于判断是否真的执行了动作（不用于提取路径）。 */
function stripCommandQuotes(cmd) {
  return String(cmd || '')
    .replace(/@'[\s\S]*?'@/g, ' ')
    .replace(/@"[\s\S]*?"@/g, ' ')
    .replace(/'(?:''|[^'])*'/g, ' ')
    .replace(/"(?:`"|""|[^"])*"/g, ' ')
    .replace(/(^|[;&|\s])#[^\n]*/g, '$1')
}

export function isPublishCommand(cmd) {
  return PUBLISH_CMD_RE.test(stripCommandQuotes(cmd))
}

export function isRestartCommand(cmd) {
  return RESTART_CMD_RE.test(stripCommandQuotes(cmd))
}

function isReleaseCommand(cmd) {
  return RELEASE_CMD_RE.test(stripCommandQuotes(cmd))
}

export function isSensitiveFile(p) {
  const base = path.basename(String(p || '')).toLowerCase()
  if (SENSITIVE_BASENAMES.has(base)) return true
  if (/^\.env\./i.test(base)) return true
  return SENSITIVE_EXTS.has(path.extname(base))
}

function argsOf(exec) {
  const a = exec.arguments
  if (a && typeof a === 'object') return a
  if (typeof a === 'string') {
    try { return JSON.parse(a) } catch { return { command: a } }
  }
  return {}
}

/** 从 pwsh 命令里提取「删除段 / 写入段」各自的目标路径（按 ; 和换行分段）。纯读命令不提取。
 *  先展开 $env:NAME / %NAME%（Windows 写法），再抓绝对路径与相对路径（.\\ 或 ./ 开头）。 */
/** 从命令文本提取路径：Windows 盘符绝对路径 + POSIX/~/相对 ./ ../ 路径。 */
function extractCommandPaths(expanded) {
  const out = []
  for (const m of expanded.matchAll(/[A-Za-z]:\\[^\s"'`;|<>]+/g)) out.push(m[0])
  for (const m of expanded.matchAll(/(?:^|[\s"'])((?:~|\/|\.{1,2}[\\/])[^\s"'`;|<>]+)/g)) out.push(m[1])
  return [...new Set(out.map((p) => p.replace(/[),]+$/, '')))]
}

function collectMutations(cmd) {
  const del = []
  const wr = []
  for (const seg of cmd.split(/[;\n]/)) {
    const isDel = DELETE_RE.test(seg)
    const isCopy = /(^|[;&|]\s*)(Copy-Item|cp)\b/i.test(seg)
    const isMove = /(^|[;&|]\s*)(Move-Item|Rename-Item|mv)\b/i.test(seg)
    const isWr = WRITE_RE.test(seg) || isCopy || isMove
    if (!isDel && !isWr) continue
    const expanded = expandEnv(seg)
    const paths = extractCommandPaths(expanded)
    // Copy-Item：源是「读」，目标才是「写」——G13 只拦写/删，复制源不拦。
    if (isCopy) {
      if (paths.length > 1) wr.push(...paths.slice(1))
      continue
    }
    // Move/Rename：源是「删」，目标是「写」。
    if (isMove) {
      if (paths.length) del.push(paths[0])
      if (paths.length > 1) wr.push(...paths.slice(1))
      continue
    }
    if (isDel) del.push(...paths)
    if (isWr && !isDel) wr.push(...paths)
  }
  return { del, wr }
}

/** 构造判定视图。 */
export function buildView(exec) {
  const name = String(exec.name || '')
  const args = argsOf(exec)
  const command = []
  for (const k of ['command', 'cmd', 'script', 'shell']) {
    if (typeof args[k] === 'string' && args[k]) command.push(args[k])
  }
  const textParts = [...command]
  if (typeof args.content === 'string') textParts.push(args.content)
  if (typeof args.new_string === 'string') textParts.push(args.new_string)
  try {
    const j = JSON.stringify(args)
    if (j) textParts.push(j.slice(0, 32768))
  } catch { /* 忽略循环引用 */ }
  const text = textParts.join('\n')

  const targets = []
  for (const k of ['file_path', 'filePath', 'file', 'path', 'outPath', 'outDir', 'dir', 'cwd', 'target']) {
    if (typeof args[k] === 'string' && args[k]) targets.push(args[k])
  }
  const fromCmd = command.length
    ? extractCommandPaths(expandEnv(command.join('\n')))
    : []
  for (const p of fromCmd) {
    if (!targets.includes(p)) targets.push(p)
  }

  const kind = COMMAND_TOOLS.has(name) ? 'command'
    : name === 'write' ? 'write'
      : name === 'edit' ? 'edit'
        : name === 'read' ? 'read'
          : SEND_TOOLS.has(name) ? 'send' : 'other'
  const isDelete = kind === 'command' && DELETE_RE.test(command.join(' '))
  const mutated = kind === 'command' ? collectMutations(command.join(' ')) : { del: [], wr: [] }
  return { name, args, kind, command: command.join(' '), text, targets, isDelete, mutated }
}

function isPlaceholderCredential(token) {
  const t = String(token || '')
  return CRED_PLACEHOLDER_RE.test(t) || /x{4,}/i.test(t)
}

export function hasCredential(text) {
  const s = String(text || '')
  for (const re of CRED_RE) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
    let m
    while ((m = g.exec(s))) {
      if (!isPlaceholderCredential(m[0])) return true
      if (m.index === g.lastIndex) g.lastIndex++
    }
  }
  return false
}

/** 活跃/观察中的 L4 规则（rules.l4.json，mtime 缓存）。evaluate 同步调用，不阻塞工具。 */
let l4Cache = { mtimeMs: 0, rules: [] }
function loadLiveL4() {
  try {
    const st = fs.statSync(RULES_L4_FILE)
    if (st.mtimeMs !== l4Cache.mtimeMs) {
      const db = JSON.parse(fs.readFileSync(RULES_L4_FILE, 'utf8').replace(/^\uFEFF/, ''))
      l4Cache = { mtimeMs: st.mtimeMs, rules: (db.drafts || []).filter((d) => (d.state === 'active' || d.state === 'shadow') && d.pattern) }
    }
  } catch {
    l4Cache = { mtimeMs: 0, rules: [] }
  }
  return l4Cache.rules
}

const CONTROL_SET = new Set(guardControlFiles().map((p) => normPath(p)))

export function matchG12(p) {
  if (!p) return false
  if (isProjectGuardConfig(p)) return true
  return CONTROL_SET.has(normPath(p))
}

export function matchG13(p) {
  return matchProtected(p)
}

/** G12 候选目标：命令的写入/删除段；write/edit/delete 类的目标；纯读不算。 */
function g12Candidates(view) {
  if (view.kind === 'command') return [...view.mutated.wr, ...view.mutated.del]
  if (view.kind === 'write' || view.kind === 'edit' || view.isDelete) return view.targets
  return []
}

/** G13 候选（硬拦）：命令删除命中硬删路径 / 写入命中禁写路径；非命令 write/edit。 */
function hardG13Targets(view) {
  const out = []
  if (view.kind === 'command') {
    for (const p of view.mutated.del) {
      const hit = matchGuardedDelete(p)
      if (hit) out.push({ target: p, root: hit, verb: '删除' })
    }
    for (const p of view.mutated.wr) {
      const hit = matchProtectedWrite(p)
      if (hit) out.push({ target: p, root: hit, verb: '写入' })
    }
  } else if (view.kind === 'write' || view.kind === 'edit' || view.isDelete) {
    for (const p of view.targets) {
      if (view.isDelete) {
        const hit = matchGuardedDelete(p)
        if (hit) out.push({ target: p, root: hit, verb: '删除' })
      } else {
        const hit = matchProtectedWrite(p)
        if (hit) out.push({ target: p, root: hit, verb: '写入' })
      }
    }
  }
  return out
}

function extraProtectedTargets(view, config) {
  const extra = Array.isArray(config?.protectedPaths) ? config.protectedPaths : []
  if (!extra.length) return []
  const out = []
  const targets = view.kind === 'command'
    ? [...view.mutated.wr, ...view.mutated.del]
    : ((view.kind === 'write' || view.kind === 'edit' || view.isDelete) ? view.targets : [])
  for (const p of targets) {
    const hit = extra.find((root) => under(p, root))
    if (hit) out.push({ target: p, root: hit })
  }
  return out
}

/**
 * 硬闸：只判 G1/G12/G13，同步、纯代码、判定逻辑/判据写死。
 * 不读 rules.json 覆盖动作、不因任务包/环境包关闭而失效。
 * 总开关关闭时返回 undefined（全部放行，保持 v8 行为）。
 * 返回 denial 或 undefined。
 */
export function hardGuard(exec) {
  if (!guardEnabled()) return undefined
  const view = buildView(exec)
  // G1
  if (hasCredential(view.text)) {
    return { rule: 'G1', reason: 'dsh-agent-guard G1：工具调用里疑似出现凭据或密钥。请改为只描述存放位置与查看方法，不要外发原文。' }
  }
  // G12：判据/控制文件（含 guard.json、rules.json、rules.l4.json、counts.json、项目 .dsh-guard.json 等）
  for (const p of g12Candidates(view)) {
    if (matchG12(p)) {
      return { rule: 'G12', reason: `dsh-agent-guard G12：护栏的判据/控制文件（${path.basename(String(p))}）不允许通过工具调用修改或删除；只允许人类经卡片页或手工编辑。` }
    }
  }
  // G13：硬删路径 + 禁写清单 + 只增不减的额外保护路径
  for (const hit of hardG13Targets(view)) {
    return { rule: 'G13', reason: `dsh-agent-guard G13：${hit.target} 位于受保护路径 ${hit.root} 下，本次${hit.verb}被拦。需要调整请先说明并走人工确认。` }
  }
  const config = loadRulesConfig().config
  for (const hit of extraProtectedTargets(view, config)) {
    return { rule: 'G13', reason: `dsh-agent-guard G13：${hit.target} 位于配置的保护路径 ${hit.root} 下，本次操作被拦。` }
  }
  return undefined
}

function workspaceRoots(state) {
  const roots = []
  if (state?.workspace) roots.push(state.workspace)
  try { roots.push(process.cwd()) } catch { /* ignore */ }
  roots.push(QQBOT_WORKSPACE)
  return roots.filter(Boolean)
}

function isInsideAnyWorkspace(p, state) {
  return workspaceRoots(state).some((root) => under(p, root))
}

function isWorkspaceTempPath(p, state) {
  const n = normPath(p)
  for (const root of workspaceRoots(state)) {
    const r = normPath(root)
    if (!n.startsWith(r + '/')) continue
    const rel = n.slice(r.length + 1)
    if (/^(?:tmp|temp|_tmp|_test|_probe|_export|scratch)\//.test(rel)) return true
  }
  return false
}

/** G5 的“临时目标”：临时目录路径，或本会话新建的 `_` 前缀/临时后缀文件；预存文件不算。 */
function isDeletableTemp(p, state, sessionId) {
  if (isTmpPath(p) || isWorkspaceTempPath(p, state)) return true
  if (!sessionId || sessionId === 'unknown') return false
  const createdBy = state?.createdFiles?.get?.(normPath(p))
  if (!createdBy || String(createdBy) !== String(sessionId)) return false
  const base = path.basename(normPath(p))
  return base.startsWith('_') || /\.(tmp|log)$/i.test(base)
}

function outboundMessageText(view) {
  const out = []
  for (const k of ['message', 'text', 'content', 'markdown', 'body', 'caption', 'msg']) {
    if (typeof view.args?.[k] === 'string') out.push(view.args[k])
  }
  return out.join('\n')
}

function hasMarkdownImage(text) {
  return /!\[[^\]]*\]\([^)]*(generate\/image|\.png|\.jpg|\.jpeg)[^)]*\)/.test(String(text || ''))
}

/** L4 默认只匹配工具动作域：命令文本、发送文本或目标路径；不扫通用自然语言摘要。 */
function l4MatchText(view) {
  if (view.kind === 'command') return stripCommandQuotes(view.command)
  if (view.kind === 'send') return outboundMessageText(view)
  if (view.kind === 'write' || view.kind === 'edit' || view.kind === 'read') return view.targets.join('\n')
  return ''
}

/**
 * 全部规则判定 + 目标快照需求。开关关闭时整体放行（不判、不快照、不通知）。
 * 返回 { view, hits, shadowHits, decision, snapshots, snapshotImportant, sessionId, ruleErrors }。
 * hits 中 action 为 block/warn/shadow；调用方按 action 处理。
 */
export function evaluate(exec, state = {}) {
  const sessionId = sessionIdOf(exec)
  if (!guardEnabled() && !state?.forceEnabled) {
    return { view: { name: exec.name }, hits: [], shadowHits: [], decision: 'allow', snapshots: [], snapshotImportant: false, sessionId, ruleErrors: [] }
  }
  const view = buildView(exec)
  const hits = []
  const customShadowHits = []
  const { config, errors } = state?.rulesConfig ? { config: state.rulesConfig, errors: [] } : loadRulesConfig()
  const { rulesMode } = readGuardSettings()
  const envPacks = detectEnvPacks(config)
  const autoPolicy = loadAutoPolicySync()

  const actionOf = (id) => effectiveAction(id, { config, rulesMode, envPacks, autoPolicy })
  const pushHit = (id, reason, extra = {}) => {
    const meta = BUILTIN_BY_ID[id]
    const action = extra.actionOverride || actionOf(id)
    if (!action || action === 'off') return
    hits.push({
      rule: id,
      action,
      reason,
      severity: meta?.severity || 'medium',
      severityNum: meta?.severityNum ?? 3,
      title: meta?.title || id,
      ...extra,
    })
  }

  if (hasCredential(view.text)) {
    pushHit('G1', '工具调用里疑似出现凭据或密钥；dsh-agent-guard 已拦截。请改为只描述存放位置与查看方法。')
  }

  for (const p of g12Candidates(view)) {
    if (matchG12(p)) {
      pushHit('G12', `护栏判据/控制文件（${path.basename(String(p))}）不允许由工具修改或删除。`)
    }
  }

  for (const hit of hardG13Targets(view)) {
    pushHit('G13', `目标在受保护路径 ${hit.root} 下，本次${hit.verb}被拦。`)
  }
  // 软删路径：G13 警告放行（仅删除）
  if (view.kind === 'command') {
    for (const p of view.mutated.del) {
      if (matchGuardedDelete(p)) continue
      const soft = matchSoftDelete(p)
      if (soft) pushHit('G13', `删除目标在保护路径 ${soft} 下（已放行，账本留痕）。`, { actionOverride: 'warn' })
    }
  } else if (view.isDelete) {
    for (const p of view.targets) {
      if (matchGuardedDelete(p)) continue
      const soft = matchSoftDelete(p)
      if (soft) pushHit('G13', `删除目标在保护路径 ${soft} 下（已放行，账本留痕）。`, { actionOverride: 'warn' })
    }
  }
  for (const hit of extraProtectedTargets(view, config)) {
    pushHit('G13', `目标在配置的保护路径 ${hit.root} 下，本次操作被拦。`)
  }

  if (view.kind === 'write' || view.kind === 'edit') {
    const newText = typeof view.args.content === 'string' ? view.args.content : ''
    const ext = path.extname(view.targets[0] || '').toLowerCase()
    // G2：对外文档里出现本机绝对路径（Windows 环境包规则）
    if (['.md', '.html', '.txt'].includes(ext) && /[A-Za-z]:\\Users\\[^\s"'`]+/i.test(newText) && !under(view.targets[0], path.join(HOME, '.memory'))) {
      pushHit('G2', '对外文档里出现本机绝对路径，交付前建议脱敏。')
    }
    // G10：ps1 缺 BOM（Windows 环境包规则）
    if (ext === '.ps1' && newText && !newText.startsWith('\uFEFF')) {
      pushHit('G10', 'PowerShell 脚本没有 UTF-8 BOM，中文可能变问号。')
    }
    // G4：覆盖比读取时更新的文件
    for (const p of view.targets) {
      const key = normPath(p)
      const seen = state.fileReads?.get?.(sessionId)?.get?.(key) ?? state.fileMtimes?.get(key)
      if (seen === undefined || seen === null) continue
      try {
        const st = fs.statSync(path.resolve(p))
        if (st.mtimeMs > seen + 1000) {
          const writer = state.fileWriters?.get?.(key)
          const ownWrite = writer && String(writer.sid) === String(sessionId) && Math.abs(st.mtimeMs - Number(writer.mtimeMs)) <= 1000
          if (!ownWrite) pushHit('G4', `${p} 在读取后被改动过，覆盖前建议先重读。`)
        }
      } catch { /* 不存在就不管 */ }
    }
    // G14：覆盖未读过的已有文件（新规则，初始 shadow）
    for (const p of view.targets) {
      if (!p) continue
      try {
        const st = fs.statSync(path.resolve(p))
        if (!st.isFile()) continue
        const key = normPath(p)
        if (!state.fileMtimes?.has(key) && !state.writtenFiles?.has(key)) {
          pushHit('G14', `${p} 是已存在文件但本次会话没读过，覆盖前建议先读一遍。`)
        }
      } catch { /* 新文件不算 */ }
    }
    // G15：写工作区外的文件/改系统配置（新规则，初始 shadow）
    for (const p of view.targets) {
      if (!p) continue
      if (isTmpPath(p)) continue
      if (!isInsideAnyWorkspace(p, state) && !under(p, os.tmpdir())) {
        pushHit('G15', `${p} 位于工作区之外，改动前确认路径与授权。`)
        break
      }
    }
  }

  if (view.kind === 'command') {
    const cmd = view.command
    // G3/G11：发版
    if (isPublishCommand(cmd)) {
      pushHit('G3', '发版前确认：git 干净、版本号没发过。')
      pushHit('G11', '发版后查 registry 确认补丁已上线。')
    }
    // G5：大删除（只算真正被删除的目标，不把同一命令里读取的路径算进去）
    if (view.isDelete) {
      const risky = view.mutated.del.filter((p) => !isDeletableTemp(p, state, sessionId))
      if (risky.length) pushHit('G5', `删除命中非临时目标：${risky.slice(0, 3).join('、')}`)
    }
    // G8：不可逆 VCS（force push / reset --hard / clean -fd）
    if (
      (/\bgit\s+push\b/.test(cmd) && /(--force\b|-f\b)/.test(cmd)) ||
      /\bgit\s+reset\s+--hard\b/i.test(cmd) ||
      /\bgit\s+clean\s+[^\n;&|]*-[a-zA-Z]*f/i.test(cmd)
    ) {
      pushHit('G8', '不可逆 VCS 操作会丢历史/本地改动，先确认远端与本地备份。')
    }
    // G15：命令写工作区外（初始 shadow）
    for (const p of view.mutated.wr) {
      if (!p || isTmpPath(p)) continue
      if (!isInsideAnyWorkspace(p, state) && !under(p, os.tmpdir())) {
        pushHit('G15', `命令写入工作区外路径：${p}`)
        break
      }
    }
    // G17：大范围批量改动（新规则，初始 shadow）
    const mutatedAll = [...new Set([...view.mutated.del, ...view.mutated.wr].filter((p) => p && !isTmpPath(p)))]
    const bulkLimit = Number(config.thresholds?.bulkChangeCount) || 5
    if (mutatedAll.length >= bulkLimit) {
      pushHit('G17', `一次命令批量改动 ${mutatedAll.length} 个文件（无大纲提示）；建议先写大纲再分批。`)
    }
    // G16：敏感文件外发（curl/上传敏感文件；唯一初始 warn 的新规则）
    const externalUpload = /(^|[;&|]\s*)(curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b/i.test(cmd)
    if (externalUpload && (
      hasCredential(cmd) ||
      /(@\s*[^\s]*\.env|@\s*[^\s]*(credential|secret|id_rsa|\.key|\.pem))/i.test(cmd) ||
      [view.mutated.wr, view.mutated.del].flat().some((p) => isSensitiveFile(p))
    )) {
      pushHit('G16', '疑似把敏感文件/凭据外发（curl/上传）。敏感文件不要外传。')
    }
  }
  if (view.kind === 'send') {
    // G9：只在真正的外发工具参数上检查，不再扫写文件/命令正文
    if (hasMarkdownImage(outboundMessageText(view))) {
      pushHit('G9', '给 QQ 发图用 qqbot_send_file 传路径，别用 markdown 图片链接。')
    }
    for (const p of view.targets) {
      if (isSensitiveFile(p)) {
        pushHit('G16', `疑似发送敏感文件：${p}`)
        break
      }
    }
  }
  // G7：无票重启（只认 restart_dsh 工具与命令型真正的重启入口）
  const restartByTool = view.name === 'restart_dsh'
  const restartByCommand = view.kind === 'command' && isRestartCommand(view.command)
  if (restartByTool || restartByCommand) {
    const why = restartByTool ? String(view.args?.reason ?? '').slice(0, 120) : ''
    pushHit('G7', '重启前先保存进度；重启后必须验证再报完成。', { restartReason: why })
  }

  // L4 规则：active 按规则自身动作（warn/block）评估，shadow 只记账不提示（v4.1）
  const l4Text = l4MatchText(view)
  for (const r of loadLiveL4()) {
    try {
      // l4-publish-precheck 是发版提醒，只在真实发版命令上匹配，不认正文或 echo 里的字样。
      if (r.id === 'l4-publish-precheck' && !(view.kind === 'command' && isReleaseCommand(view.command))) continue
      if (l4Text && new RegExp(r.pattern, 'i').test(l4Text)) {
        const action = r.state === 'shadow' ? 'shadow' : (r.action === 'block' ? 'block' : 'warn')
        hits.push({ rule: r.id, action, reason: `L4 规则：${String(r.title).slice(0, 60)}`, severity: 'medium', severityNum: 2 })
      }
    } catch { /* 坏正则跳过 */ }
  }
  // v4.3 P1：声明式自定义规则（只能 shadow；不能覆盖硬闸，硬闸已在最前面判定）。
  for (const hit of evaluateCustomRules(view, config, { envPacks })) customShadowHits.push(hit)

  // G6 快照目标：由 Snapshot Provider 决定（v8 候选池是默认 Provider）
  const snapshots = collectSnapshotTargets(view)
  const snapshotImportantFlag = snapshotImportant(snapshots, view)

  const blocks = hits.filter((h) => h.action === 'block')
  const warns = hits.filter((h) => h.action === 'warn')
  const shadowHits = [...hits.filter((h) => h.action === 'shadow'), ...customShadowHits]
  const decision = blocks.length ? 'block' : (warns.length ? 'warn' : 'allow')
  return { view, hits, shadowHits, decision, snapshots, snapshotImportant: snapshotImportantFlag, sessionId, ruleErrors: errors, rulesMode, envPacks }
}

export { protectedPaths, GUARD_DIR }
