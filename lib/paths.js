// 路径与归一化工具。所有保护路径集中在这里，规则与账本共用。
import os from 'node:os'
import path from 'node:path'

export const HOME = os.homedir()

/** 护栏自己的数据目录（与 DSH_HOME 解耦，便于独立备份/迁移）。 */
export const GUARD_DIR = path.join(HOME, '.dsh-agent-guard')
export const LEDGER_DIR = path.join(GUARD_DIR, 'ledger')
export const RULES_FILE = path.join(GUARD_DIR, 'rules.json')
export const COUNTS_FILE = path.join(GUARD_DIR, 'counts.json')
export const MISTAKES_FILE = path.join(GUARD_DIR, 'mistakes.json')
export const ENVIRONMENT_FILE = path.join(GUARD_DIR, 'environment.json')
export const GUARD_LOG = path.join(GUARD_DIR, 'guard.log')
export const GUARD_CONFIG = path.join(GUARD_DIR, 'guard.json')
export const SNAPSHOT_DIR = path.join(GUARD_DIR, 'restore')
export const CHECKS_DIR = path.join(GUARD_DIR, 'checks')

/** QQ bot 工作区：日常文件操作（含删除临时文件）都在这里，永不按保护路径拦。 */
export const QQBOT_WORKSPACE = path.join(HOME, '.dsh-qqbot', 'workspace')

/** DSH 主目录：优先环境变量，其次 ~/.dsh。 */
export function dshHome() {
  return process.env.DSH_HOME ? path.resolve(process.env.DSH_HOME) : path.join(HOME, '.dsh')
}

/** 展开命令里的 %NAME%、$env:NAME、${env:NAME}（Windows 常见写法），便于路径归一化比对。 */
export function expandEnv(p) {
  if (typeof p !== 'string') return p
  let s = p
  s = s.replace(/%([A-Za-z0-9_]+)%/g, (m, n) => (process.env[n] !== undefined ? process.env[n] : m))
  s = s.replace(/\$env:([A-Za-z0-9_]+)/gi, (m, n) => (process.env[n] !== undefined ? process.env[n] : m))
  return s
}

/** 归一化：展开环境变量、转小写、正斜杠、去尾部分隔符，便于前缀比较。 */
export function normPath(p) {
  if (typeof p !== 'string' || !p.trim()) return ''
  let s = path.resolve(expandEnv(p).trim()).replace(/\\/g, '/').toLowerCase()
  if (s.length > 1) s = s.replace(/\/+$/, '')
  return s
}

/** p 是否命中 root 或 root 之下。 */
export function under(p, root) {
  const a = normPath(p)
  const b = normPath(root)
  if (!a || !b) return false
  return a === b || a.startsWith(b + '/')
}

/**
 * 硬删路径（G13 硬拦，永不降级）：删了真回不来：
 * - 护栏自己的数据目录与账本
 * - rescue 快照目录
 * - 凭据文件
 * - DSH 的 storages 状态
 */
export function guardedDeletes() {
  const home = HOME
  const dsh = dshHome()
  return [
    path.join(home, '.dsh-agent-guard'),
    path.join(dsh, 'rescue'),
    path.join(dsh, 'rescue-scrollback'),
    path.join(dsh, '.credentials.yaml'),
    path.join(dsh, '.credentials.yml'),
    path.join(dsh, 'storages'),
  ]
}

/**
 * 软删路径（G13 警告放行）：正常维护/插件开发会删旧文件，
 * 记录到账本即可，不阻断（删了也能从 git/快照找回）：
 * - 记忆库、插件目录、profiles、qqbot 工作区（工作区另有豁免）、会话状态文件
 */
export function softDeletes() {
  const home = HOME
  const dsh = dshHome()
  return [
    path.join(home, '.memory'),
    path.join(dsh, 'plugins'),
    path.join(dsh, 'profiles'),
    path.join(dsh, 'memory-sessions.json'),
    path.join(dsh, 'dsh-help-me-to-ask-sessions.json'),
  ]
}

/** 完整保护路径（软删 + 硬删，供文档/诊断/兼容用）。 */
export function protectedPaths() {
  return [...guardedDeletes(), ...softDeletes(), path.join(HOME, '.dsh-qqbot')]
}

/**
 * 禁写清单（G13：写入/修改拦截）：只拦「被改了会出事」的位置。
 * ~/.memory、~/.dsh-qqbot、plugins、profiles 允许写（正常维护 + G6 快照），只拦删除。
 */
export function protectedWrites() {
  const home = HOME
  const dsh = dshHome()
  return [
    path.join(home, '.dsh-agent-guard'),
    path.join(dsh, '.credentials.yaml'),
    path.join(dsh, '.credentials.yml'),
    path.join(dsh, 'rescue'),
    path.join(dsh, 'rescue-scrollback'),
    path.join(dsh, 'storages'),
  ]
}

/** 命中完整保护路径时返回 root（用于提示），否则 undefined。 */
export function matchProtected(p) {
  const target = normPath(p)
  if (!target) return undefined
  // 工作区内的文件操作永远放行（临时文件/生成物的正常删除）
  if (under(target, QQBOT_WORKSPACE)) return undefined
  for (const root of protectedPaths()) {
    if (under(target, root)) return root
  }
  return undefined
}

/** 命中硬删路径时返回 root（G13 硬拦：账本/救援/凭据/storages）。 */
export function matchGuardedDelete(p) {
  const target = normPath(p)
  if (!target) return undefined
  if (under(target, QQBOT_WORKSPACE)) return undefined
  for (const root of guardedDeletes()) {
    if (under(target, root)) return root
  }
  return undefined
}

/** 命中软删路径时返回 root（G13 警告放行：记忆库/插件/profiles/状态文件）。 */
export function matchSoftDelete(p) {
  const target = normPath(p)
  if (!target) return undefined
  if (under(target, QQBOT_WORKSPACE)) return undefined
  for (const root of softDeletes()) {
    if (under(target, root)) return root
  }
  return undefined
}

/** 命中禁写路径时返回 root，否则 undefined。guard.json（总开关）本身永远可写，方便随时关闭护栏。 */
export function matchProtectedWrite(p) {
  const target = normPath(p)
  if (!target) return undefined
  if (target === normPath(GUARD_CONFIG)) return undefined
  // 独立检查 agent 的产物目录（checks/*.json）必须可写，否则检查结论落不了盘
  if (under(target, CHECKS_DIR)) return undefined
  for (const root of protectedWrites()) {
    if (under(target, root)) return root
  }
  return undefined
}
