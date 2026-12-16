// v4.2 §1.4 全局共享自动变更配额：autonomy 规则升降与 L4 自动流转共用同一份配额。
// 同一评估周期（默认 24h）最多 1 次自动变更；每自然日最多 dailyChangeLimit（默认 5）次；
// 安全回滚不调用本模块，不占配额。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { QUOTA_FILE } from './paths.js'
import { internalWriteFileSync, internalRenameSync } from './internal-capability.js'

const DAY_MS = 24 * 60 * 60 * 1000

function dayKey(now) {
  return new Date(now).toISOString().slice(0, 10)
}

export function loadSharedQuota() {
  try {
    const raw = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8').replace(/^\uFEFF/, ''))
    if (!raw || typeof raw !== 'object') throw new Error('bad quota')
    return {
      version: 1,
      day: String(raw.day || ''),
      dayCount: Math.max(0, Number(raw.dayCount) || 0),
      lastAutoChangeAt: Math.max(0, Number(raw.lastAutoChangeAt) || 0),
    }
  } catch {
    return { version: 1, day: '', dayCount: 0, lastAutoChangeAt: 0 }
  }
}

export function saveSharedQuota(quota) {
  fs.mkdirSync(path.dirname(QUOTA_FILE), { recursive: true })
  const tmp = `${QUOTA_FILE}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`
  const payload = {
    version: 1,
    day: String(quota.day || ''),
    dayCount: Math.max(0, Number(quota.dayCount) || 0),
    lastAutoChangeAt: Math.max(0, Number(quota.lastAutoChangeAt) || 0),
  }
  internalWriteFileSync('quota', tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  JSON.parse(fs.readFileSync(tmp, 'utf8'))
  internalRenameSync('quota', tmp, QUOTA_FILE)
  return payload
}

/** 检查共享配额：返回 ok / reason（quota-cycle | quota-day） / 当天计数。 */
export function checkSharedQuota(now = Date.now(), cfg = {}) {
  const q = loadSharedQuota()
  const today = dayKey(now)
  const dayCount = q.day === today ? q.dayCount : 0
  const evalMs = Math.max(1, Number(cfg.evalIntervalMs) || DAY_MS)
  const dailyLimit = Math.max(1, Number(cfg.dailyChangeLimit) || 5)
  if (q.lastAutoChangeAt && now - q.lastAutoChangeAt < evalMs) {
    return { ok: false, reason: 'quota-cycle', day: today, dayCount, lastAutoChangeAt: q.lastAutoChangeAt }
  }
  if (dayCount >= dailyLimit) {
    return { ok: false, reason: 'quota-day', day: today, dayCount, lastAutoChangeAt: q.lastAutoChangeAt }
  }
  return { ok: true, day: today, dayCount, lastAutoChangeAt: q.lastAutoChangeAt }
}

/** 应用一次自动变更时消费配额；安全回滚不得调用。 */
export function consumeSharedQuota(now = Date.now(), cfg = {}) {
  const gate = checkSharedQuota(now, cfg)
  if (!gate.ok) return gate
  const saved = saveSharedQuota({
    day: gate.day,
    dayCount: gate.dayCount + 1,
    lastAutoChangeAt: now,
  })
  return { ok: true, day: saved.day, dayCount: saved.dayCount, lastAutoChangeAt: saved.lastAutoChangeAt }
}
