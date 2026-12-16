// 会话级豁免：人类经卡片页/审批创建，或 v4.1 自动冷却（by='auto'，会话级、TTL ≤24h）。
import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { EXEMPTIONS_FILE } from './paths.js'
import { internalWriteFileSync } from './internal-capability.js'

export const MAX_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
// v4.1 自动冷却：同一规则 10 分钟内高频命中且无失败/纠正信号 → 会话级免打扰（≤24h）。
export const AUTO_COOL_WINDOW_MS = 10 * 60 * 1000
export const AUTO_COOL_HITS = 3

export function loadExemptions() {
  try {
    const raw = JSON.parse(fs.readFileSync(EXEMPTIONS_FILE, 'utf8').replace(/^\uFEFF/, ''))
    const items = Array.isArray(raw?.items) ? raw.items : []
    return { items }
  } catch {
    return { items: [] }
  }
}

export function saveExemptions(db) {
  fs.mkdirSync(path.dirname(EXEMPTIONS_FILE), { recursive: true })
  internalWriteFileSync('exemptions', EXEMPTIONS_FILE, JSON.stringify({ items: db.items || [] }, null, 2) + '\n', 'utf8')
}

function pruneExpired(db, now) {
  db.items = db.items.filter((e) => Number(e.expiresAt) > now)
}

/** 创建会话级豁免（human 经控制面校验；auto 仅限自动冷却内部调用，必须限定会话）。 */
export function createExemption({ ruleId, sessionId = '*', ttlMs = DEFAULT_TTL_MS, by = 'human', reason = '', now = Date.now() } = {}) {
  if (!ruleId) throw new Error('ruleId required')
  const origin = by === 'auto' ? 'auto' : 'human'
  if (origin === 'auto' && (!sessionId || sessionId === '*')) throw new Error('自动冷却必须限定会话')
  const ttl = Math.max(0, Math.min(Number(ttlMs) || DEFAULT_TTL_MS, MAX_TTL_MS))
  const db = loadExemptions()
  pruneExpired(db, now)
  // 同一规则 + 会话只保留一条最新豁免
  db.items = db.items.filter((e) => !(e.ruleId === ruleId && e.sessionId === sessionId && e.expiresAt > now))
  const item = {
    id: 'ex-' + crypto.randomUUID().slice(0, 8),
    ruleId,
    sessionId,
    createdAt: new Date(now).toISOString(),
    expiresAt: now + ttl,
    by: origin,
    auto: origin === 'auto',
    reason: String(reason).slice(0, 120),
  }
  db.items.push(item)
  saveExemptions(db)
  return item
}

export function listExemptions(now = Date.now()) {
  const db = loadExemptions()
  pruneExpired(db, now)
  return db.items
}

/** 某规则在指定会话是否被豁免（item.sessionId='*' 表示所有会话）。 */
export function findExemption(ruleId, sessionId, now = Date.now()) {
  const items = listExemptions(now)
  return items.find((e) => e.ruleId === ruleId && (e.sessionId === '*' || e.sessionId === sessionId)) || null
}

export function isExempted(ruleId, sessionId, now = Date.now()) {
  return Boolean(findExemption(ruleId, sessionId, now))
}

/** 自动冷却纯判定：窗口内高频命中且无失败/人工纠正信号。 */
export function autoCoolDecision({
  hitTimes = [], lastFailureAt = 0, lastCorrectionAt = 0,
  now = Date.now(), windowMs = AUTO_COOL_WINDOW_MS, minHits = AUTO_COOL_HITS,
} = {}) {
  const recent = (hitTimes || []).filter((t) => Number(t) <= now && now - Number(t) <= windowMs)
  const failureInWindow = Boolean(lastFailureAt) && now - Number(lastFailureAt) <= windowMs
  const correctionInWindow = Boolean(lastCorrectionAt) && now - Number(lastCorrectionAt) <= windowMs
  return {
    ok: recent.length >= minHits && !failureInWindow && !correctionInWindow,
    hits: recent.length,
    failureInWindow,
    correctionInWindow,
  }
}

/** 自动取消冷却：失败/返工/人工纠正时摘掉 by='auto' 的豁免（手工豁免不动）。 */
export function cancelAutoExemptions({ sessionId = '', ruleIds = null, now = Date.now(), reason = '' } = {}) {
  const db = loadExemptions()
  pruneExpired(db, now)
  const wanted = ruleIds ? new Set(ruleIds.map(String)) : null
  const keep = []
  const removed = []
  for (const item of db.items) {
    const match = item && item.by === 'auto' &&
      (!sessionId || item.sessionId === sessionId) &&
      (!wanted || wanted.has(String(item.ruleId)))
    if (match) removed.push({ ...item, cancelReason: String(reason).slice(0, 80), cancelledAt: now })
    else keep.push(item)
  }
  if (removed.length) {
    db.items = keep
    saveExemptions(db)
  }
  return removed
}
