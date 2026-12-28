// 错题本 v3.1（方案第二节）：suspected / confirmed / corrected / archived 四态 + 三维权重 + 任务匹配 Top-K。
// 权重公式（方案第五节）：W = S × R × T
//   S = severity（1 可改 / 3 返工 / 5 不可逆）
//   R = 1 + min(log2(1 + count), 3)      30 天窗口复发系数，封顶 4
//   T = 0.5 + 0.5 × 2^(-d/30)            d = 距最近一次 confirmed 的天数
// 连续成功降权：2 次 −10% / 3 次 −20% / 5 次 −40%；再次 confirmed 恢复。
// 生命周期（2026-12-11 老大定）：confirmed → 首次验证通过 corrected → 改正后连续再成功 2 次（successStreak≥3）archived；
// corrected 超过 30 天无复发自动视为 archived。archived 不再进权重榜/开工提醒，卸载时随数据目录一并清除。
import fs from 'node:fs/promises'
import path from 'node:path'
import { GUARD_DIR } from './paths.js'
import { internalWriteFile } from './internal-capability.js'

export const MISTAKES_FILE = path.join(GUARD_DIR, 'mistakes.json')
const MAX_RECORDS = 200
const MAX_RECENT = 5
/** 归档阈值：successStreak ≥ 3（第 1 次是转 corrected，之后连续 2 次无复发即归档） */
const ARCHIVE_STREAK = 3
/** corrected 超过多少天无复发，自动视为已归档 */
const ARCHIVE_AFTER_DAYS = 30
/** 0.7.8：confirmed 超过多少天无复发（按 lastAt）自动冷归档；不代表已改正，只是移出待办/Top-K。 */
export const CONFIRMED_ARCHIVE_DAYS = 14

// 默认 triggers：错题没有显式 triggers 时，按 ruleId 给一组任务匹配关键词（纯规则，不调模型）
export const RULE_TRIGGERS = {
  G1: ['凭据', '密钥', 'api_key', 'token', 'password', '凭证'],
  G2: ['对外', '文档', '路径脱敏', '用户名', 'username'],
  G3: ['发版', '发布', 'npm', '包里', '发布包'],
  G4: ['覆盖', '并发', '同时改', '改文件'],
  G5: ['批量删除', '大量删除', 'rm -rf', '清空'],
  G6: ['插件', '快照', 'guard', 'housekeeper', '配置', '重启'],
  G7: ['重启', 'restart'],
  G8: ['push', 'force', 'main', 'master', '强推'],
  G9: ['图片', 'markdown', 'qq'],
  G10: ['ps1', 'powershell', 'bom', '编码'],
  G11: ['重复发布', '同版本', 'publish'],
  G12: ['rules.json', 'counts.json', '判据', '规则库', '护栏配置'],
  G13: ['救援', '.dsh-agent-guard', '保护路径', 'credentials', '记忆库', 'rescue', 'soul'],
  G14: ['覆盖', '未读', '已有文件', '先读再改'],
  G15: ['工作区外', '系统配置', '路径授权'],
  G16: ['外发', '泄露', 'curl', '上传', '敏感文件', '.env'],
  G17: ['批量', '大范围', '多文件', '大纲'],
}

export async function loadMistakes() {
  try {
    const raw = await fs.readFile(MISTAKES_FILE, 'utf8')
    const db = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (db && Array.isArray(db.records)) return { version: 3, records: db.records }
  } catch { /* 不存在或损坏：空库 */ }
  return { version: 3, records: [] }
}

export async function saveMistakes(db) {
  const out = { version: 3, records: db.records.slice(-MAX_RECORDS) }
  await fs.mkdir(GUARD_DIR, { recursive: true })
  await internalWriteFile('mistakes', MISTAKES_FILE, JSON.stringify(out, null, 2), 'utf8')
}

/** 三维权重（含连续成功降权）；archived 不计权重。
 *  v9.3：frozen（规则被豁免/关闭）时把 T 的计时冻结在冻结起点（不改 R、不改已有 W）。 */
export function weightOf(r, now = Date.now(), { frozen = false, frozenAt = null } = {}) {
  if (r.state === 'archived') return 0
  const count = Number(r.count) || 0
  const R = 1 + Math.min(Math.log2(1 + count), 3)
  const last = Date.parse(r.lastAt || '')
  const effectiveNow = frozen && Number.isFinite(frozenAt) ? Math.min(now, frozenAt) : now
  const d = Number.isFinite(last) ? Math.max(0, (effectiveNow - last) / 86400000) : 999
  const T = 0.5 + 0.5 * Math.pow(2, -d / 30)
  const S = Number(r.severity) || 3
  let W = S * R * T
  const streak = Number(r.successStreak) || 0
  if (r.state === 'corrected' || streak >= 5) W *= 0.6
  else if (streak >= 3) W *= 0.8
  else if (streak >= 2) W *= 0.9
  return Math.round(W * 10) / 10
}

/** corrected 超过 ARCHIVE_AFTER_DAYS 天无复发 → 视为已归档（惰性判断，不写盘）。 */
export function isArchivedOutdated(r, now = Date.now(), { frozen = false } = {}) {
  if (r.state !== 'corrected') return false
  if (frozen) return false
  const last = Date.parse(r.lastAt || '')
  if (!Number.isFinite(last)) return false
  return now - last > ARCHIVE_AFTER_DAYS * 86400000
}

/** 0.7.8：confirmed 超过 CONFIRMED_ARCHIVE_DAYS 天无复发 → 冷归档（不是已改正）。 */
export function isConfirmedStale(r, now = Date.now(), { frozen = false } = {}) {
  if (!r || r.state !== 'confirmed') return false
  if (frozen) return false
  const last = Date.parse(r.lastAt || r.firstAt || '')
  if (!Number.isFinite(last)) return false
  return now - last > CONFIRMED_ARCHIVE_DAYS * 86400000
}

/**
 * 0.7.8：错题到期复核（确定性、无模型）。由 autonomy 周期（含干跑）和 task_close 调用。
 * - corrected 满 30 天无复发 → archived
 * - confirmed 满 14 天无复发 → archived（冷存档，不代表已改正）
 * 返回变更条数；冻结规则关联的错题不动。
 */
export function reviewMistakes(db, now = Date.now(), { frozenRuleIds = null } = {}) {
  let changed = 0
  for (const r of db.records) {
    if (!r || recordFrozen(r, frozenRuleIds)) continue
    if (r.state === 'corrected' && isArchivedOutdated(r, now)) {
      r.state = 'archived'
      r.archivedAt = new Date(now).toISOString()
      r.archiveReason = 'corrected-stale-30d'
      changed += 1
    } else if (r.state === 'confirmed' && isConfirmedStale(r, now)) {
      r.state = 'archived'
      r.archivedAt = new Date(now).toISOString()
      r.archiveReason = 'confirmed-stale-14d'
      changed += 1
    }
  }
  return changed
}

/** 任务匹配分 M：命中 triggers=1，只命中 ruleId/type=0.5，不命中=0。 */
export function matchScore(r, text) {
  const t = String(text || '').toLowerCase()
  if (!t) return 0.5
  const triggers = (Array.isArray(r.triggers) && r.triggers.length ? r.triggers : RULE_TRIGGERS[r.ruleId] || [])
    .map((x) => String(x).toLowerCase())
  if (triggers.some((x) => x && t.includes(x))) return 1
  if (String(r.ruleId || '').toLowerCase() && t.includes(String(r.ruleId).toLowerCase())) return 0.5
  return 0
}

/** 判断错题是否关联到被冻结（豁免/规则关闭）的规则。 */
function recordFrozen(rec, frozenRuleIds) {
  if (!frozenRuleIds || !frozenRuleIds.size) return false
  const ids = Array.isArray(rec.sourceRuleIds) && rec.sourceRuleIds.length
    ? rec.sourceRuleIds
    : (rec.ruleId ? [rec.ruleId] : [])
  return ids.length > 0 && ids.every((id) => frozenRuleIds.has(id))
}

/**
 * 开工卡 Top-K：只取 confirmed（未整改）的记录，按 P=W×M 排序；corrected/archived 不再提醒。
 * v9.3：被豁免/关闭规则关联的错题降档（移出本次 Top-K，空位由次优补位）；不改 W。
 */
export function topMistakes(db, text, k = 5, { frozenRuleIds = null } = {}) {
  const now = Date.now()
  return db.records
    .filter((r) => r.state === 'confirmed' && !recordFrozen(r, frozenRuleIds))
    .map((r) => {
      const W = weightOf(r, now)
      const M = matchScore(r, text)
      return { ...r, W, M, P: Math.round(W * M * 10) / 10 }
    })
    .filter((r) => r.M > 0)
    .sort((a, b) => b.P - a.P)
    .slice(0, Math.max(1, k))
}

/**
 * 记录一条错误。
 * mode='suspect'：AI 自检发现但无硬证据 → suspected，不计权重（但仍可被 topMistakes 忽略）。
 * mode='confirm'：有硬证据（exit≠0 / 回读失败 / 文件未生成 / 版本不对 / 服务不响应 / diff 未保存）。
 * 同 type+ruleId 已有记录时累积 count；confirmed 会清空 successStreak 并恢复 state（含从 archived 复活）。
 */
export function recordError(db, { type, ruleId, severity = 3, evidence = '', mode = 'suspect', triggers = null, sourceRuleIds = null, sessionId = '' }) {
  const nowIso = new Date().toISOString()
  const key = `${type}::${ruleId}`
  const sidText = String(sessionId || '')
  const rec = db.records.find((r) => `${r.type}::${r.ruleId}` === key)
  if (!rec) {
    const sample = String(evidence || '').trim().slice(0, 200)
    const fresh = {
      id: 'mk-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
      type, ruleId, severity,
      state: mode === 'confirm' ? 'confirmed' : 'suspected',
      count: mode === 'confirm' ? 1 : 0,
      successStreak: 0,
      firstAt: nowIso, lastAt: nowIso,
      recent: [nowIso],
      evidence: evidence || '',
      triggers: triggers || null,
      distilled: null,
      sourceRuleIds: Array.isArray(sourceRuleIds) && sourceRuleIds.length ? [...new Set(sourceRuleIds)] : (ruleId ? [String(ruleId)] : []),
      experienceId: null,
      semanticKey: null,
      supportSessions: sidText ? [sidText] : [],
      contextSamples: sample ? [sample] : [],
    }
    fresh.experienceId = fresh.id
    fresh.semanticKey = `l3:${type}:${ruleId}`
    db.records.push(fresh)
    return fresh
  }
  rec.lastAt = nowIso
  rec.recent = [...(rec.recent || []), nowIso].slice(-MAX_RECENT)
  if (sidText) {
    if (!Array.isArray(rec.supportSessions)) rec.supportSessions = []
    if (!rec.supportSessions.includes(sidText)) rec.supportSessions.push(sidText)
    if (rec.supportSessions.length > 50) rec.supportSessions = rec.supportSessions.slice(-50)
  }
  {
    const sample = String(evidence || '').trim().slice(0, 200)
    if (sample) {
      if (!Array.isArray(rec.contextSamples)) rec.contextSamples = []
      if (!rec.contextSamples.includes(sample)) rec.contextSamples.push(sample)
      if (rec.contextSamples.length > 8) rec.contextSamples = rec.contextSamples.slice(-8)
    }
  }
  if (Array.isArray(sourceRuleIds) && sourceRuleIds.length) {
    rec.sourceRuleIds = [...new Set([...(rec.sourceRuleIds || []), ...sourceRuleIds])]
  } else if (!Array.isArray(rec.sourceRuleIds) || !rec.sourceRuleIds.length) {
    rec.sourceRuleIds = rec.ruleId ? [String(rec.ruleId)] : []
  }
  if (mode === 'confirm') {
    rec.count = (Number(rec.count) || 0) + 1
    rec.evidence = evidence || rec.evidence
    rec.state = 'confirmed'
    rec.successStreak = 0
    delete rec.archivedAt
    delete rec.archiveReason
    if (triggers) rec.triggers = triggers
  } else if (rec.state === 'corrected' || rec.state === 'archived') {
    rec.state = 'suspected'
  }
  return rec
}

/** 同类任务自动验证通过一次 → successStreak++；confirmed 首次通过转 corrected；corrected 连续再成功 2 次转 archived。 */
export function markSuccess(db, type, ruleId, { frozenRuleIds = null } = {}) {
  const rec = db.records.find((r) => r.type === type && r.ruleId === ruleId)
  if (!rec) return undefined
  // 豁免/规则关闭期间：successStreak 不计入也不打断
  if (recordFrozen(rec, frozenRuleIds)) return rec
  rec.successStreak = (Number(rec.successStreak) || 0) + 1
  if (rec.state === 'confirmed' && rec.successStreak >= 1) rec.state = 'corrected'
  else if (rec.state === 'corrected' && rec.successStreak >= ARCHIVE_STREAK) {
    rec.state = 'archived'
    rec.archivedAt = new Date().toISOString()
    rec.archiveReason = 'success-streak'
  }
  return rec
}

/** 供卡片/摘要用的简单统计（过期 corrected 计入 archived）。 */
export function mistakeStats(db, now = Date.now()) {
  const byState = { suspected: 0, confirmed: 0, corrected: 0, archived: 0 }
  let totalW = 0
  for (const r of db.records) {
    if (r.state === 'archived' || isArchivedOutdated(r, now)) byState.archived += 1
    else byState[r.state] = (byState[r.state] || 0) + 1
    totalW += weightOf(r, now)
  }
  return { total: db.records.length, ...byState, totalW: Math.round(totalW * 10) / 10 }
}
