// 错题本 v3（方案第二节）：suspected / confirmed / corrected 三态 + 三维权重 + 任务匹配 Top-K。
// 权重公式（方案第五节）：W = S × R × T
//   S = severity（1 可改 / 3 返工 / 5 不可逆）
//   R = 1 + min(log2(1 + count), 3)      30 天窗口复发系数，封顶 4
//   T = 0.5 + 0.5 × 2^(-d/30)            d = 距最近一次 confirmed 的天数
// 连续成功降权：2 次 −10% / 3 次 −20% / 5 次 −40%；再次 confirmed 恢复。
import fs from 'node:fs/promises'
import path from 'node:path'
import { GUARD_DIR } from './paths.js'

export const MISTAKES_FILE = path.join(GUARD_DIR, 'mistakes.json')
const MAX_RECORDS = 200
const MAX_RECENT = 5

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
  await fs.writeFile(MISTAKES_FILE, JSON.stringify(out, null, 2), 'utf8')
}

/** 三维权重（含连续成功降权）。 */
export function weightOf(r, now = Date.now()) {
  const count = Number(r.count) || 0
  const R = 1 + Math.min(Math.log2(1 + count), 3)
  const last = Date.parse(r.lastAt || '')
  const d = Number.isFinite(last) ? Math.max(0, (now - last) / 86400000) : 999
  const T = 0.5 + 0.5 * Math.pow(2, -d / 30)
  const S = Number(r.severity) || 3
  let W = S * R * T
  const streak = Number(r.successStreak) || 0
  if (r.state === 'corrected' || streak >= 5) W *= 0.6
  else if (streak >= 3) W *= 0.8
  else if (streak >= 2) W *= 0.9
  return Math.round(W * 10) / 10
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

/** 开工卡 Top-K：只取 confirmed（或 corrected 但近期仍在窗口内）的记录，按 P=W×M 排序。 */
export function topMistakes(db, text, k = 5) {
  const now = Date.now()
  return db.records
    .filter((r) => r.state === 'confirmed' || r.state === 'corrected')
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
 * 同 type+ruleId 已有记录时累积 count；confirmed 会清空 successStreak 并恢复 state。
 */
export function recordError(db, { type, ruleId, severity = 3, evidence = '', mode = 'suspect', triggers = null }) {
  const nowIso = new Date().toISOString()
  const key = `${type}::${ruleId}`
  const rec = db.records.find((r) => `${r.type}::${r.ruleId}` === key)
  if (!rec) {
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
    }
    db.records.push(fresh)
    return fresh
  }
  rec.lastAt = nowIso
  rec.recent = [...(rec.recent || []), nowIso].slice(-MAX_RECENT)
  if (mode === 'confirm') {
    rec.count = (Number(rec.count) || 0) + 1
    rec.evidence = evidence || rec.evidence
    rec.state = 'confirmed'
    rec.successStreak = 0
    if (triggers) rec.triggers = triggers
  } else if (rec.state === 'corrected') {
    rec.state = 'suspected'
  }
  return rec
}

/** 同类任务自动验证通过一次 → successStreak++，confirmed 首次通过自动转 corrected。 */
export function markSuccess(db, type, ruleId) {
  const rec = db.records.find((r) => r.type === type && r.ruleId === ruleId)
  if (!rec) return undefined
  rec.successStreak = (Number(rec.successStreak) || 0) + 1
  if (rec.state === 'confirmed' && rec.successStreak >= 1) rec.state = 'corrected'
  return rec
}

/** 供卡片/摘要用的简单统计。 */
export function mistakeStats(db) {
  const now = Date.now()
  const byState = { suspected: 0, confirmed: 0, corrected: 0 }
  let totalW = 0
  for (const r of db.records) {
    byState[r.state] = (byState[r.state] || 0) + 1
    totalW += weightOf(r, now)
  }
  return { total: db.records.length, ...byState, totalW: Math.round(totalW * 10) / 10 }
}
