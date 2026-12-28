// 路径与归一化工具。所有保护路径集中在这里，规则与账本共用。
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
export const RULES_L4_FILE = path.join(GUARD_DIR, 'rules.l4.json')
export const EXEMPTIONS_FILE = path.join(GUARD_DIR, 'exemptions.json')
export const TASK_STATE_FILE = path.join(GUARD_DIR, 'task-state.json')
export const PENDING_TASK_FILE = path.join(GUARD_DIR, 'pending-task.json')
/** 0.7.7：guard 进程实例标记（pid + 启动时刻），用于发现任意重启并触发自动续跑。 */
export const GUARD_INSTANCE_FILE = path.join(GUARD_DIR, 'guard-instance.json')
export const PENDING_CHECK_FILE = path.join(GUARD_DIR, 'pending-check.json')
export const REPORT_FILE = path.join(GUARD_DIR, 'report.md')
/** v4.1：自动闭环策略状态（自动层动作 + 历史 + 冷却/配额）与通知队列。 */
export const AUTONOMY_FILE = path.join(GUARD_DIR, 'autonomy.json')
export const AUTONOMY_NOTICES_FILE = path.join(GUARD_DIR, 'notices.json')
/** v4.3：独立账本聚合与重要 outcome 归档（原始账本轮转/清理后仍保留）。 */
export const AGGREGATES_FILE = path.join(GUARD_DIR, 'aggregates.json')
export const OUTCOMES_ARCHIVE_FILE = path.join(GUARD_DIR, 'outcomes-archive.json')
/** v4.3 P1：环境探测状态机（连续成功/失败计数、一次性提示）。 */
export const ENV_PROBE_FILE = path.join(GUARD_DIR, 'env-probe.json')
/** v4.2 全局共享自动变更配额（agent 不可直接改；只由内部能力写入）。 */
export const QUOTA_FILE = path.join(GUARD_DIR, 'auto-quota.json')

/** 护栏插件自身安装目录（只读保护，防 agent 改写护栏代码/注册入口）。 */
export const GUARD_PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 常见 npm 全局包目录里的护栏副本（只读保护）。 */
export function guardPackageRoots() {
  const roots = [GUARD_PACKAGE_DIR]
  if (process.platform === 'win32') {
    roots.push(path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'npm', 'node_modules', 'dsh-agent-guard'))
  } else {
    roots.push('/usr/local/lib/node_modules/dsh-agent-guard', '/usr/lib/node_modules/dsh-agent-guard')
  }
  return roots
}

/** QQ bot 工作区：日常文件操作（含删除临时文件）都在这里，永不按保护路径拦。
 *  默认 ~/.dsh-qqbot/workspace，可用 DSH_AGENT_GUARD_QQ_WORKSPACE 覆盖（便于换机器/自定义安装）。 */
export const QQBOT_WORKSPACE = process.env.DSH_AGENT_GUARD_QQ_WORKSPACE
  ? path.resolve(expandEnv(process.env.DSH_AGENT_GUARD_QQ_WORKSPACE))
  : path.join(HOME, '.dsh-qqbot', 'workspace')

/** DSH 主目录：优先环境变量，其次 ~/.dsh。 */
export function dshHome() {
  return process.env.DSH_HOME ? path.resolve(process.env.DSH_HOME) : path.join(HOME, '.dsh')
}

/** 展开命令里的 %NAME%、$env:NAME、${env:NAME}、$NAME、${NAME} 与 ~ 家目录前缀，便于跨平台路径归一化比对。 */
export function expandEnv(p) {
  if (typeof p !== 'string') return p
  let s = p
  s = s.replace(/%([A-Za-z0-9_]+)%/g, (m, n) => (process.env[n] !== undefined ? process.env[n] : m))
  s = s.replace(/\$\{env:([A-Za-z0-9_]+)\}/gi, (m, n) => (process.env[n] !== undefined ? process.env[n] : m))
  s = s.replace(/\$env:([A-Za-z0-9_]+)/gi, (m, n) => (process.env[n] !== undefined ? process.env[n] : m))
  s = s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, n) => (process.env[n] !== undefined ? process.env[n] : m))
  s = s.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, n) => (process.env[n] !== undefined ? process.env[n] : m))
  if (s === '~') s = HOME
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(HOME, s.slice(2))
  return s
}

/** 归一化：展开环境变量、正斜杠、去尾部分隔符；仅 Windows 折小写（POSIX 路径大小写敏感）。 */
export function normPath(p) {
  if (typeof p !== 'string' || !p.trim()) return ''
  let s = path.resolve(expandEnv(p).trim()).replace(/\\/g, '/')
  if (process.platform === 'win32') s = s.toLowerCase()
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
    ...guardPackageRoots(),
    // DSH 插件安装目录 / profiles 里对护栏自身的链接目标（路径里带 dsh-agent-guard 的 node_modules 目录）
    path.join(dsh, 'plugins', 'dsh-agent-guard'),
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

/**
 * 命中禁写路径时返回 root，否则 undefined。
 * v9.3：guard.json / rules.json 等控制面不再对工具可写（仅人类经卡片页或人工编辑）；
 * 唯一保留的例外是独立检查 agent 的产物目录 checks/（由 index.js 的检查 agent 白名单再兜一层）。
 */
export function matchProtectedWrite(p) {
  const target = normPath(p)
  if (!target) return undefined
  // 独立检查 agent 的产物目录（checks/*.json）必须可写，否则检查结论落不了盘
  if (under(target, CHECKS_DIR)) return undefined
  // 任何 node_modules 下的 dsh-agent-guard 副本都按护栏自身保护
  if (/(^|\/)node_modules\/dsh-agent-guard(\/|$)/.test(target)) return '/node_modules/dsh-agent-guard'
  for (const root of protectedWrites()) {
    if (under(target, root)) return root
  }
  return undefined
}

/** 项目级护栏配置 `.dsh-guard.json`：任何工作区里都只允许人类编辑，agent 工具写/删走硬闸。 */
export function isProjectGuardConfig(p) {
  const base = path.basename(String(p || '')).toLowerCase()
  return base === '.dsh-guard.json'
}

/** 护栏控制面/状态文件清单（G12：判据/控制文件，agent 工具写/删硬拦）。 */
export function guardControlFiles() {
  return [
    GUARD_CONFIG, RULES_FILE, RULES_L4_FILE, COUNTS_FILE, EXEMPTIONS_FILE,
    TASK_STATE_FILE, PENDING_TASK_FILE, PENDING_CHECK_FILE,
    ENVIRONMENT_FILE, MISTAKES_FILE, REPORT_FILE, GUARD_LOG,
    AUTONOMY_FILE, AUTONOMY_NOTICES_FILE,
    AGGREGATES_FILE, OUTCOMES_ARCHIVE_FILE,
    ENV_PROBE_FILE,
    QUOTA_FILE,
  ]
}
