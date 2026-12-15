// 人类会话级豁免：只有人类经卡片页/审批才能创建；默认 TTL ≤24h。
import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { EXEMPTIONS_FILE } from './paths.js'

export const MAX_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000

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
  fs.writeFileSync(EXEMPTIONS_FILE, JSON.stringify({ items: db.items || [] }, null, 2) + '\n', 'utf8')
}

function pruneExpired(db, now) {
  db.items = db.items.filter((e) => Number(e.expiresAt) > now)
}

/** 创建会话级豁免（human only——调用方须经 Host 人类授权校验）。 */
export function createExemption({ ruleId, sessionId = '*', ttlMs = DEFAULT_TTL_MS, by = 'human', reason = '', now = Date.now() } = {}) {
  if (!ruleId) throw new Error('ruleId required')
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
    by,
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
