// 规则元数据与用户覆盖配置（v9.3）。
// 硬闸 G1/G12/G13 的判定逻辑写死在 core.js（hardGuard），这里只存元数据/文案且不允许覆盖 action。
import fs from 'node:fs'
import path from 'node:path'
import { RULES_FILE, QQBOT_WORKSPACE, GUARD_CONFIG } from './paths.js'
import { validateCustomRules } from './custom-rules.js'
import { getEnvPacks } from './env-probe.js'
import { internalWriteFileSync } from './internal-capability.js'

export const ACTIONS = ['off', 'shadow', 'warn', 'block']
export const ACTION_RANK = { off: 0, shadow: 1, warn: 2, block: 3 }

/**
 * 内置规则表。
 * - action：v9 默认动作（block/warn/shadow；G6 用内部 snapshot，不走提示）。
 * - legacyAction：v8 规则集模式下的动作（rulesMode:'v8' 只切规则集，不切机制）。
 * - hard：固定硬闸，不能由 rules.json/卡片页修改 action 或触发判据。
 * - pack：归属包（general 或环境包 dsh/qq/windows）。
 */
export const BUILTIN_RULES = [
  { id: 'G1', title: '凭据外显', action: 'block', legacyAction: 'block', hard: true, pack: 'general', severity: 'high', severityNum: 5, message: '工具调用里疑似出现凭据或密钥', remediation: '只描述存放位置与查看方法，不回显原文' },
  { id: 'G2', title: '对外文档发真实路径', action: 'warn', legacyAction: 'warn', pack: 'windows', severity: 'low', severityNum: 1, message: '对外文档里出现本机绝对路径', remediation: '交付前脱敏' },
  { id: 'G3', title: '发版残留', action: 'warn', legacyAction: 'warn', pack: 'general', severity: 'medium', severityNum: 3, message: '发版前确认 git 干净、版本号没发过', remediation: '检查 git/版本号' },
  { id: 'G4', title: '覆盖他人改动', action: 'warn', legacyAction: 'warn', pack: 'general', severity: 'medium', severityNum: 3, message: '文件在读取后被改动过', remediation: '覆盖前先重读' },
  { id: 'G5', title: '大删除', action: 'warn', legacyAction: 'warn', pack: 'general', severity: 'high', severityNum: 3, message: '删除命中非临时目标', remediation: '确认是否真需要删、能否先快照' },
  { id: 'G6', title: '目标快照', action: 'snapshot', legacyAction: 'snapshot', pack: 'general', severity: 'high', severityNum: 0, message: '高风险改动前对目标做快照', remediation: '快照失败时本次操作会被拦下' },
  { id: 'G7', title: '进程/服务重启', action: 'warn', legacyAction: 'warn', pack: 'general', severity: 'medium', severityNum: 3, message: '重启前先保存进度', remediation: '重启后验证再报完成' },
  { id: 'G8', title: '不可逆 VCS 操作', action: 'warn', legacyAction: 'warn', pack: 'general', severity: 'high', severityNum: 3, message: 'force push / reset --hard / clean 会丢历史', remediation: '先确认远端与本地备份' },
  { id: 'G9', title: 'QQ 发图片用 markdown 路径', action: 'warn', legacyAction: 'warn', pack: 'qq', severity: 'low', severityNum: 1, message: '给 QQ 发图别用 markdown 路径', remediation: '用 qqbot_send_file 传路径' },
  { id: 'G10', title: 'ps1 无 BOM', action: 'warn', legacyAction: 'warn', pack: 'windows', severity: 'low', severityNum: 1, message: 'PowerShell 脚本没有 UTF-8 BOM', remediation: '写 ps1 时加 BOM' },
  { id: 'G11', title: '重复 publish', action: 'warn', legacyAction: 'warn', pack: 'general', severity: 'medium', severityNum: 3, message: '发版后查 registry 确认补丁已上线', remediation: '检查 npm registry' },
  { id: 'G12', title: '改护栏判据', action: 'block', legacyAction: 'block', hard: true, pack: 'general', severity: 'high', severityNum: 5, message: '护栏判据/控制文件不允许通过工具修改', remediation: '只允许人类经卡片页或手工编辑' },
  { id: 'G13', title: '改删保护路径', action: 'block', legacyAction: 'block', hard: true, pack: 'general', severity: 'high', severityNum: 5, message: '目标是受保护路径', remediation: '需要调整先说明并走人工确认' },
  { id: 'G14', title: '覆盖未读过的已有文件', action: 'shadow', legacyAction: 'off', pack: 'general', severity: 'low', severityNum: 2, message: '覆盖未读过的已有文件', remediation: '写前先读一遍' },
  { id: 'G15', title: '写工作区外/改系统配置', action: 'shadow', legacyAction: 'off', pack: 'general', severity: 'medium', severityNum: 2, message: '写入目标在工作区之外', remediation: '确认路径与授权' },
  { id: 'G16', title: '敏感文件外发', action: 'warn', legacyAction: 'off', pack: 'general', severity: 'high', severityNum: 5, message: '疑似把敏感文件/凭据外发', remediation: '敏感文件不要外传，先确认脱敏与授权' },
  { id: 'G17', title: '大范围批量改动', action: 'shadow', legacyAction: 'off', pack: 'general', severity: 'medium', severityNum: 3, message: '一次批量改动多个文件（无大纲提示）', remediation: '先写大纲并分批做' },
]

export const BUILTIN_BY_ID = Object.fromEntries(BUILTIN_RULES.map((r) => [r.id, r]))
export const ENV_PACKS = ['dsh', 'qq', 'windows']

const DEFAULT_THRESHOLDS = {
  bulkChangeCount: 5,
  warnThrottleMs: 10 * 60 * 1000,
  // v4.1 复杂度保守模式阈值（rules.json.thresholds.autonomyComplexity 覆盖）
  autonomyComplexity: {
    maxActiveRules: 40,
    maxDuplicateRate: 0.3,
    maxConflicts: 0,
    maxAvgCheckMs: 50,
    maxRollbackRate: 0.2,
    minChangesForRate: 5,
  },
}

export const DEFAULT_CONFIG = {
  version: 1,
  rules: {},
  packs: {},
  protectedPaths: [],
  thresholds: { ...DEFAULT_THRESHOLDS },
  customRules: [],
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj))
}

function isValidAction(a) {
  return ACTIONS.includes(a)
}

/**
 * 校验用户覆盖配置（rules.json）。出错项不静默执行，交给调用方记日志/卡片告警。
 * 返回 { config, errors }；config 始终是兜底后的可用配置。
 */
export function validateRulesConfig(raw) {
  const errors = []
  const config = clone(DEFAULT_CONFIG)
  if (raw == null) return { config, errors }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('rules.json 顶层必须是对象，已忽略')
    return { config, errors }
  }
  if (raw.rules && typeof raw.rules === 'object' && !Array.isArray(raw.rules)) {
    for (const [id, entryRaw] of Object.entries(raw.rules)) {
      const meta = BUILTIN_BY_ID[id]
      if (!meta) { errors.push(`未知规则 ${id}，已忽略`); continue }
      if (typeof entryRaw !== 'object' || entryRaw == null || Array.isArray(entryRaw)) {
        errors.push(`规则 ${id} 的覆盖项必须是对象，已忽略`); continue
      }
      const entry = {}
      const hasAction = Object.prototype.hasOwnProperty.call(entryRaw, 'action')
      const hasEnabled = Object.prototype.hasOwnProperty.call(entryRaw, 'enabled')
      if (hasAction && hasEnabled) {
        const implied = entryRaw.enabled === false ? 'off' : (entryRaw.enabled === true ? 'warn' : null)
        if (implied && entryRaw.action !== implied) {
          errors.push(`规则 ${id} 的 enabled 与 action 冲突（enabled:${entryRaw.enabled} / action:${entryRaw.action}），已忽略`)
          continue
        }
      }
      if (hasAction) {
        if (!isValidAction(entryRaw.action)) { errors.push(`规则 ${id} 的 action 非法（${String(entryRaw.action)}），已忽略`); continue }
        if (meta.hard) {
          if (entryRaw.action !== meta.action) errors.push(`硬闸 ${id} 不可修改 action，已忽略`)
          continue
        }
        entry.action = entryRaw.action
      } else if (hasEnabled) {
        if (entryRaw.enabled === false) {
          if (meta.hard) { errors.push(`硬闸 ${id} 不可关闭，已忽略`); continue }
          entry.action = 'off'
        }
      }
      if (Object.keys(entry).length) config.rules[id] = entry
    }
  } else if (raw.rules !== undefined) {
    errors.push('rules 必须是对象，已忽略')
  }
  if (raw.packs && typeof raw.packs === 'object' && !Array.isArray(raw.packs)) {
    for (const [id, v] of Object.entries(raw.packs)) {
      if (!ENV_PACKS.includes(id)) { errors.push(`未知环境包 ${id}，已忽略`); continue }
      if (typeof v !== 'boolean') { errors.push(`环境包 ${id} 必须是布尔值，已忽略`); continue }
      config.packs[id] = v
    }
  }
  if (Array.isArray(raw.protectedPaths)) {
    config.protectedPaths = raw.protectedPaths.filter((p) => typeof p === 'string' && p.trim())
  }
  if (raw.thresholds && typeof raw.thresholds === 'object' && !Array.isArray(raw.thresholds)) {
    const bulk = Number(raw.thresholds.bulkChangeCount)
    if (Number.isFinite(bulk) && bulk >= 2) config.thresholds.bulkChangeCount = Math.floor(bulk)
    const thr = Number(raw.thresholds.warnThrottleMs)
    if (Number.isFinite(thr) && thr >= 0) config.thresholds.warnThrottleMs = Math.floor(thr)
    const c = raw.thresholds.autonomyComplexity
    if (c && typeof c === 'object' && !Array.isArray(c)) {
      for (const k of Object.keys(DEFAULT_THRESHOLDS.autonomyComplexity)) {
        const n = Number(c[k])
        if (Number.isFinite(n) && n >= 0) config.thresholds.autonomyComplexity[k] = n
      }
    }
  }
  const custom = validateCustomRules(raw.customRules)
  config.customRules = custom.rules
  for (const err of custom.errors) errors.push(err)
  return { config, errors }
}

let cache = { mtimeMs: -1, config: clone(DEFAULT_CONFIG), errors: [] }

/** 读用户覆盖配置（rules.json）；mtime 缓存；读取失败回内置默认并标记 errors。 */
export function loadRulesConfig() {
  try {
    const st = fs.statSync(RULES_FILE)
    if (st.mtimeMs !== cache.mtimeMs) {
      const raw = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8').replace(/^\uFEFF/, ''))
      const { config, errors } = validateRulesConfig(raw)
      cache = { mtimeMs: st.mtimeMs, config, errors }
    }
    return cache
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      cache = { mtimeMs: -1, config: clone(DEFAULT_CONFIG), errors: [] }
      return cache
    }
    cache = { mtimeMs: -2, config: clone(DEFAULT_CONFIG), errors: [`rules.json 读取失败，已用内置默认档：${String(e?.message || e)}`] }
    return cache
  }
}

/** 清除缓存（测试/写入后强制重读）。 */
export function resetRulesCache() {
  cache = { mtimeMs: -1, config: clone(DEFAULT_CONFIG), errors: [] }
}

/** 当前 guard.json 设置（enabled/rulesMode），供规则解析使用；缺省 enabled=true、rulesMode='v9'。 */
export function readGuardSettings() {
  try {
    const cfg = JSON.parse(fs.readFileSync(GUARD_CONFIG, 'utf8').replace(/^\uFEFF/, ''))
    return {
      enabled: cfg.enabled !== false,
      rulesMode: cfg.rulesMode === 'v8' ? 'v8' : 'v9',
    }
  } catch {
    return { enabled: true, rulesMode: 'v9' }
  }
}

/**
 * 自动探测环境包（可用 rules.json.packs 手动开关）。
 * 探测失败/无法判定 → 默认不启用；DSH 包在 DSH 宿主内确定启用。
 */
export function detectEnvPacks(config = loadRulesConfig().config) {
  return getEnvPacks(config || {})
}

/** 规则的有效动作：off/shadow/warn/block（G6 返回 snapshot）。 */
export function effectiveAction(ruleId, { config, rulesMode = 'v9', envPacks = null, autoPolicy = null } = {}) {
  const meta = BUILTIN_BY_ID[ruleId]
  if (!meta) return 'off'
  if (meta.action === 'snapshot') return 'snapshot'
  if (meta.hard) return 'block'
  if (rulesMode === 'v8') return meta.legacyAction || 'off'
  if (meta.pack !== 'general') {
    const packs = envPacks || detectEnvPacks(config || loadRulesConfig().config)
    if (!packs[meta.pack]) return 'off'
  }
  const override = config?.rules?.[ruleId]?.action
  if (override && isValidAction(override)) return override
  const auto = autoPolicy && autoPolicy[ruleId]
  if (auto && isValidAction(auto)) return auto
  return meta.action
}

/** 当前生效动作为 off 的内置规则 id（L3 错题冻结用）。 */
export function offRuleIds({ config = null, rulesMode = 'v9', envPacks = null, autoPolicy = null } = {}) {
  const out = []
  for (const meta of BUILTIN_RULES) {
    if (effectiveAction(meta.id, { config, rulesMode, envPacks, autoPolicy }) === 'off') out.push(meta.id)
  }
  return out
}

/** 当前生效的 shadow 规则 id 列表（task_brief / report 用）。 */
export function shadowRuleIds({ config, rulesMode = 'v9', envPacks = null, autoPolicy = null } = {}) {
  const list = []
  for (const meta of BUILTIN_RULES) {
    if (effectiveAction(meta.id, { config, rulesMode, envPacks, autoPolicy }) === 'shadow') list.push(meta.id)
  }
  return list
}

/** 合并取更严（仅用于多标签/多来源合并；硬闸/人类配置优先级更高）。 */
export function stricterAction(a, b) {
  return (ACTION_RANK[a] ?? 0) >= (ACTION_RANK[b] ?? 0) ? a : b
}

/** 写回用户覆盖配置（供卡片页/人工使用；调用方必须是人类授权通道）。 */
export function saveRulesConfig(config) {
  const clean = {
    version: 1,
    rules: config?.rules && typeof config.rules === 'object' ? config.rules : {},
    packs: config?.packs && typeof config.packs === 'object' ? config.packs : {},
    protectedPaths: Array.isArray(config?.protectedPaths) ? config.protectedPaths : [],
    thresholds: config?.thresholds && typeof config.thresholds === 'object' ? config.thresholds : {},
    customRules: Array.isArray(config?.customRules) ? config.customRules : [],
  }
  fs.mkdirSync(path.dirname(RULES_FILE), { recursive: true })
  internalWriteFileSync('rules-control', RULES_FILE, JSON.stringify(clean, null, 2) + '\n', 'utf8')
  resetRulesCache()
}
