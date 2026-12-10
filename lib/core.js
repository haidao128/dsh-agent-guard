// 判定核心：工具调用 → 视图 → 13 条规则 → 决策。
// 规则表（G1–G13）见下；hardGuard 是同步、纯代码的硬闸（G1/G12/G13），不受任何配置影响。
import fs from 'node:fs'
import path from 'node:path'
import {
  HOME, GUARD_DIR, RULES_FILE, COUNTS_FILE, GUARD_CONFIG, dshHome, normPath, under, matchProtected, matchGuardedDelete, matchSoftDelete, matchProtectedWrite, protectedPaths, expandEnv,
} from './paths.js'
import { RULES_L4_FILE } from './l4.js'

/** 护栏总开关：~/.dsh-agent-guard/guard.json 的 enabled（false=关闭；mtime 缓存，改文件即时生效）。 */
let enabledCache = { mtimeMs: 0, value: true }
export function guardEnabled() {
  try {
    const st = fs.statSync(GUARD_CONFIG)
    if (st.mtimeMs !== enabledCache.mtimeMs) {
      // 容忍 PowerShell 写的 UTF-8 BOM（Set-Content -Encoding UTF8 会带 BOM）
      const cfg = JSON.parse(fs.readFileSync(GUARD_CONFIG, 'utf8').replace(/^\uFEFF/, ''))
      enabledCache = { mtimeMs: st.mtimeMs, value: cfg.enabled !== false }
    }
  } catch {
    // 文件不存在或损坏：默认开启（fail-safe：护栏宁可多管）
  }
  return enabledCache.value
}

export const RULES = {
  G1: { title: '凭据外显', action: 'block', severity: 5 },
  G2: { title: '对外文档发真实路径', action: 'warn', severity: 1 },
  G3: { title: '发版残留', action: 'warn', severity: 3 },
  G4: { title: '覆盖他人改动', action: 'warn', severity: 3 },
  G5: { title: '大删除', action: 'warn', severity: 3 },
  G6: { title: '目标快照', action: 'snapshot', severity: 0 },
  G7: { title: '无票重启', action: 'warn', severity: 3 },
  G8: { title: 'force push', action: 'warn', severity: 3 },
  G9: { title: 'QQ 发图片用 markdown 路径', action: 'warn', severity: 1 },
  G10: { title: 'ps1 无 BOM', action: 'warn', severity: 1 },
  G11: { title: '重复 publish', action: 'warn', severity: 3 },
  G12: { title: '改护栏判据', action: 'block', severity: 5 },
  G13: { title: '改删保护路径', action: 'block', severity: 5 },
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
const PUBLISH_RE = /\b(npm|pnpm|yarn)\s+publish\b/
const KEY_EXT = new Set(['.md', '.json', '.yaml', '.yml', '.ps1', '.mjs', '.js', '.ts', '.sh', '.bat', '.cmd', '.toml', '.env', '.config'])

function isKeyFile(p) {
  const ext = path.extname(normPath(p))
  return KEY_EXT.has(ext)
}

function isTmpPath(p) {
  const n = normPath(p)
  return /\/(tmp|temp|node_modules)\//.test(n) || /\.(tmp|log)$/.test(n)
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
function collectMutations(cmd) {
  const del = []
  const wr = []
  for (const seg of cmd.split(/[;\n]/)) {
    const isDel = DELETE_RE.test(seg)
    const isCopy = /(^|[;&|]\s*)Copy-Item\b/i.test(seg)
    const isMove = /(^|[;&|]\s*)(Move-Item|Rename-Item)\b/i.test(seg)
    const isWr = WRITE_RE.test(seg)
    if (!isDel && !isWr) continue
    const expanded = expandEnv(seg)
    const paths = [
      ...(expanded.match(/[A-Za-z]:\\[^\s"'`;|<>]+/g) ?? []),
      ...(expanded.match(/(?:^|[\s"'])(\.[\\/][^\s"'`;|<>]+)/g) ?? []).map((m) => m.trim().replace(/^["'\s]+/, '')),
    ].map((m) => m.replace(/[),]+$/, ''))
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
  for (const k of ['file_path', 'path', 'outPath', 'outDir', 'dir', 'cwd', 'target']) {
    if (typeof args[k] === 'string' && args[k]) targets.push(args[k])
  }
  const fromCmd = command.length
    ? (expandEnv(command.join('\n')).match(/[A-Za-z]:\\[^\s"'`;|<>]+/g) ?? [])
    : []
  for (const p of fromCmd) {
    const clean = p.replace(/[),]+$/, '')
    if (!targets.includes(clean)) targets.push(clean)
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

export function hasCredential(text) {
  return CRED_RE.some((re) => re.test(text))
}

/** 已转正的 L4 规则（rules.l4.json，mtime 缓存）。evaluate 同步调用，不阻塞工具。 */
let l4Cache = { mtimeMs: 0, rules: [] }
function loadActiveL4() {
  try {
    const st = fs.statSync(RULES_L4_FILE)
    if (st.mtimeMs !== l4Cache.mtimeMs) {
      const db = JSON.parse(fs.readFileSync(RULES_L4_FILE, 'utf8').replace(/^\uFEFF/, ''))
      l4Cache = { mtimeMs: st.mtimeMs, rules: (db.drafts || []).filter((d) => d.state === 'active' && d.pattern) }
    }
  } catch {
    l4Cache = { mtimeMs: 0, rules: [] }
  }
  return l4Cache.rules
}

/** 硬闸：只判 G1/G12/G13，同步、纯代码、不读配置、不写文件。返回 denial 或 undefined。 */
export function hardGuard(exec) {
  if (!guardEnabled()) return undefined
  const view = buildView(exec)
  // G1
  if (hasCredential(view.text)) {
    return { reason: 'dsh-agent-guard G1：工具调用里疑似出现凭据或密钥。请改为只描述存放位置与查看方法，不要外发原文。' }
  }
  // G12：只拦「写入」判据文件的动作；纯读（命令类 Get-Content）放行
  const g12Candidates = view.kind === 'command' ? view.mutated.wr : view.targets
  for (const p of g12Candidates) {
    const n = normPath(p)
    if (n === normPath(RULES_FILE) || n === normPath(COUNTS_FILE)) {
      return { reason: 'dsh-agent-guard G12：护栏的判据文件（rules.json / counts.json）不允许通过工具调用修改。' }
    }
  }
  // G13：删除命中硬删路径（账本/救援/凭据/storages）；写入命中禁写清单。
  // 命令类工具只判「删除段/写入段」的目标路径，纯读命令（Get-Content 等）放行。
  // 软删路径（记忆库/插件/profiles/状态文件）不在 hardGuard 拦，由 evaluate 降为 warn。
  if (view.kind === 'command') {
    for (const p of view.mutated.del) {
      const hit = matchGuardedDelete(p)
      if (hit) return { reason: `dsh-agent-guard G13：${p} 位于受保护路径 ${hit} 下，本次操作被拦。需要调整请先说明并走人工确认。` }
    }
    for (const p of view.mutated.wr) {
      const hit = matchProtectedWrite(p)
      if (hit) return { reason: `dsh-agent-guard G13：${p} 位于受保护路径 ${hit} 下，本次写入被拦。需要调整请先说明并走人工确认。` }
    }
  } else {
    for (const p of view.targets) {
      const hit = view.isDelete
        ? matchGuardedDelete(p)
        : (view.kind === 'write' || view.kind === 'edit' ? matchProtectedWrite(p) : undefined)
      if (hit) {
        return { reason: `dsh-agent-guard G13：${p} 位于受保护路径 ${hit} 下，本次操作被拦。需要调整请先说明并走人工确认。` }
      }
    }
  }
  return undefined
}

export function matchG12(p) {
  const n = normPath(p)
  return n === normPath(RULES_FILE) || n === normPath(COUNTS_FILE)
}

export function matchG13(p) {
  return matchProtected(p)
}

/** 全部 13 条判定 + 目标快照需求。开关关闭时整体放行（不判、不快照、不通知）。 */
export function evaluate(exec, state) {
  if (!guardEnabled()) {
    return { view: { name: exec.name }, hits: [], decision: 'allow', snapshots: [], sessionId: exec.agent?.session?.id ?? 'unknown' }
  }
  const view = buildView(exec)
  const hits = []
  const sessionId = exec.agent?.session?.id ?? 'unknown'

  if (hasCredential(view.text)) {
    hits.push({ rule: 'G1', action: 'block', reason: '工具调用里疑似出现凭据或密钥；dsh-agent-guard 已拦截。请改为只描述存放位置与查看方法。' })
  }

  const g12Targets = view.kind === 'command' ? view.mutated.wr : view.targets
  for (const p of g12Targets) {
    if (matchG12(p)) {
      hits.push({ rule: 'G12', action: 'block', reason: '护栏判据文件（rules.json / counts.json）不允许由工具修改。' })
    }
  }
  if (view.kind === 'command') {
    for (const p of view.mutated.del) {
      const guarded = matchGuardedDelete(p)
      if (guarded) hits.push({ rule: 'G13', action: 'block', reason: `目标在受保护路径 ${guarded} 下，本次操作被拦。` })
      else {
        const soft = matchSoftDelete(p)
        if (soft) hits.push({ rule: 'G13', action: 'warn', reason: `删除目标在保护路径 ${soft} 下（已放行，账本留痕）。` })
      }
    }
    for (const p of view.mutated.wr) {
      const hit = matchProtectedWrite(p)
      if (hit) hits.push({ rule: 'G13', action: 'block', reason: `目标在受保护路径 ${hit} 下，本次操作被拦。` })
    }
  } else {
    for (const p of view.targets) {
      if (view.isDelete) {
        const guarded = matchGuardedDelete(p)
        if (guarded) hits.push({ rule: 'G13', action: 'block', reason: `目标在受保护路径 ${guarded} 下，本次操作被拦。` })
        else {
          const soft = matchSoftDelete(p)
          if (soft) hits.push({ rule: 'G13', action: 'warn', reason: `删除目标在保护路径 ${soft} 下（已放行，账本留痕）。` })
        }
      } else if (view.kind === 'write' || view.kind === 'edit') {
        const hit = matchProtectedWrite(p)
        if (hit) hits.push({ rule: 'G13', action: 'block', reason: `目标在受保护路径 ${hit} 下，本次操作被拦。` })
      }
    }
  }

  if (view.kind === 'write' || view.kind === 'edit') {
    const newText = typeof view.args.content === 'string' ? view.args.content : ''
    const ext = path.extname(view.targets[0] || '').toLowerCase()
    // G2：对外文档里出现本机绝对路径
    if (['.md', '.html', '.txt'].includes(ext) && /[A-Za-z]:\\Users\\[^\s"'`]+/i.test(newText) && !under(view.targets[0], path.join(HOME, '.memory'))) {
      hits.push({ rule: 'G2', action: 'warn', reason: '对外文档里出现本机绝对路径，交付前建议脱敏。' })
    }
    // G10：ps1 缺 BOM
    if (ext === '.ps1' && newText && !newText.startsWith('\uFEFF')) {
      hits.push({ rule: 'G10', action: 'warn', reason: 'PowerShell 脚本没有 UTF-8 BOM，中文可能变问号。' })
    }
    // G4：覆盖比读取时更新的文件
    for (const p of view.targets) {
      const seen = state.fileMtimes?.get(normPath(p))
      if (!seen) continue
      try {
        const st = fs.statSync(path.resolve(p))
        if (st.mtimeMs > seen + 1000) {
          hits.push({ rule: 'G4', action: 'warn', reason: `${p} 在读取后被改动过，覆盖前建议先重读。` })
        }
      } catch { /* 不存在就不管 */ }
    }
    // G6：目标快照的需求
  }

  if (view.kind === 'command') {
    const cmd = view.command
    // G3/G11：发版
    if (PUBLISH_RE.test(cmd)) {
      hits.push({ rule: 'G3', action: 'warn', reason: '发版前确认：git 干净、版本号没发过。' })
      hits.push({ rule: 'G11', action: 'warn', reason: '发版后查 registry 确认补丁已上线。' })
    }
    // G5：大删除（只算真正被删除的目标，不把同一命令里读取的路径算进去）
    if (view.isDelete) {
      const risky = view.mutated.del.filter((p) => !isTmpPath(p))
      if (risky.length) hits.push({ rule: 'G5', action: 'warn', reason: `删除命中非临时目标：${risky.slice(0, 3).join('、')}` })
    }
    // G8：force push
    if (/\bgit\s+push\b/.test(cmd) && /(--force\b|-f\b)/.test(cmd)) {
      hits.push({ rule: 'G8', action: 'warn', reason: 'force push 会覆盖远端历史。' })
    }
    // G9：QQ 图片用 markdown 路径
    if (/!\[[^\]]*\]\([^)]*(generate\/image|\.png|\.jpg|\.jpeg)[^)]*\)/.test(cmd)) {
      hits.push({ rule: 'G9', action: 'warn', reason: '给 QQ 发图用 qqbot_send_file 传路径，别用 markdown 图片链接。' })
    }
  }
  if (view.kind === 'write' || view.kind === 'edit') {
    const newText = typeof view.args.content === 'string' ? view.args.content : ''
    if (/!\[[^\]]*\]\([^)]*(generate\/image|\.png|\.jpg)[^)]*\)/.test(newText) && under(view.targets[0], path.join(HOME, '.dsh-qqbot'))) {
      hits.push({ rule: 'G9', action: 'warn', reason: '发 QQ 的图片不要用 markdown 链接，用 qqbot_send_file。' })
    }
  }
  // G7：无票重启（工具名或命令）
  if (view.name === 'restart_dsh' || /\brestart\s+dsh\b/i.test(view.text)) {
    const why = view.name === 'restart_dsh' ? String(view.args?.reason ?? '').slice(0, 120) : ''
    hits.push({ rule: 'G7', action: 'warn', reason: '重启前先保存进度；重启后必须验证再报完成。', restartReason: why })
  }

  // L4 已转正规则（来自反思草稿，观察 3 天自动转正）：正则匹配调用文本，命中记 warn
  for (const r of loadActiveL4()) {
    try {
      if (new RegExp(r.pattern, 'i').test(view.text)) {
        hits.push({ rule: r.id, action: 'warn', reason: `L4 规则：${String(r.title).slice(0, 60)}` })
      }
    } catch { /* 坏正则跳过 */ }
  }

  // 快照目标：写插件 / 动 DSH 配置与安装目录 / 删关键文件
  const snapshots = []
  const dsh = dshHome()
  const keyDirs = [
    path.join(dsh, 'plugins'),
    path.join(dsh, 'profiles'),
    path.join(dsh, 'storages'),
    path.join(dsh, 'rescue'),
    path.join(dsh, 'rescue-scrollback'),
  ]
  const snapCandidates = view.kind === 'command' ? [...view.mutated.del, ...view.mutated.wr] : view.targets
  for (const p of snapCandidates) {
    if (isTmpPath(p)) continue
    const hit = keyDirs.find((r) => under(p, r)) || (view.isDelete && isKeyFile(p) ? p : undefined)
    if (hit) snapshots.push(p)
  }

  const decision = hits.some((h) => (h.action || RULES[h.rule]?.action) === 'block') ? 'block'
    : hits.some((h) => (h.action || RULES[h.rule]?.action) === 'warn') ? 'warn' : 'allow'
  return { view, hits, decision, snapshots, sessionId }
}

export { protectedPaths, GUARD_DIR }
