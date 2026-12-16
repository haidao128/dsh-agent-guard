// v4.3 P0：告警展示节流与收尾聚合。
// 原则：节流只决定「现在弹不弹给用户看」，命中照常进账本（AOI/效果统计不受影响）。
// - high：不节流，立即提示；
// - medium：同一「规则 × 目标类别」10 分钟只提示一次；
// - low：不即时提示，进 task_close/task_check 聚合摘要。
import path from 'node:path'
import { normPath } from './paths.js'

export const DEFAULT_THROTTLE_MS = 10 * 60 * 1000
const CRED_HINT = /(^|\/)(\.env(\.|$)|\.npmrc$|\.netrc$|credentials(\.|$)|secrets(\.|$)|id_rsa$|id_ed25519$)/i

export function severityClassOf(hit) {
  if (hit?.severity === 'high' || hit?.severity === 'medium' || hit?.severity === 'low') return hit.severity
  const n = Number(hit?.severityNum)
  if (Number.isFinite(n)) {
    if (n >= 5) return 'high'
    if (n >= 3) return 'medium'
    return 'low'
  }
  return 'medium'
}

/** 目标类别：父目录 + 风险标签；命令/外发用命令前缀/outbound 兜底。最多 4 类。 */
export function targetClassesOf(view, workspace = '') {
  const ws = workspace ? normPath(workspace) : ''
  const tags = new Set()
  for (const raw of Array.isArray(view?.targets) ? view.targets : []) {
    if (!raw) continue
    const t = normPath(String(raw))
    const parent = path.posix.dirname(t) || '/'
    let tag = 'file'
    if (CRED_HINT.test(t)) tag = 'credential'
    else if (ws && !(t === ws || t.startsWith(ws + '/'))) tag = 'outside'
    else if (/\/(tmp|temp|node_modules)(\/|$)/.test(t)) tag = 'temp'
    tags.add(`${parent}|${tag}`.slice(0, 160))
  }
  if (!tags.size) {
    if (view?.kind === 'command') {
      const prefix = String(view.command || '').trim().split(/\s+/).slice(0, 2).join(' ').toLowerCase()
      tags.add(`${prefix || 'command'}|command`.slice(0, 120))
    } else if (view?.kind === 'send') {
      tags.add('send|outbound')
    } else {
      tags.add(`${view?.kind || 'other'}|other`)
    }
  }
  return [...tags].sort().slice(0, 4)
}

/**
 * 对本次 warn 命中做展示层判定。
 * 返回 { shown, suppressed }，命中对象附带 targetClass / severityClass / suppressReason。
 */
export function decideWarnThrottle(hits, { map, sid, now = Date.now(), throttleMs = DEFAULT_THROTTLE_MS, view = null, workspace = '' } = {}) {
  const shown = []
  const suppressed = []
  const classes = targetClassesOf(view, workspace)
  const targetClass = classes.join(' & ').slice(0, 240)
  const limit = Number.isFinite(throttleMs) && throttleMs >= 0 ? throttleMs : DEFAULT_THROTTLE_MS
  for (const h of hits || []) {
    const sev = severityClassOf(h)
    const base = { ...h, severity: sev, targetClass }
    if (sev === 'high') {
      shown.push({ ...base, suppressReason: '' })
      continue
    }
    if (sev === 'low') {
      suppressed.push({ ...base, suppressReason: 'low-aggregated' })
      continue
    }
    const key = `${sid || 'unknown'}:${h.rule}:${targetClass}`
    const last = Number(map?.get?.(key)) || 0
    if (now - last < limit) {
      suppressed.push({ ...base, suppressReason: 'throttled' })
      continue
    }
    if (map?.set) map.set(key, now)
    shown.push({ ...base, suppressReason: '' })
  }
  // 防 map 无限增长：只清过期键。
  try {
    if (map && map.size > 400) {
      for (const [k, t] of map) {
        if (now - Number(t) > Math.max(limit * 6, 60 * 60 * 1000)) map.delete(k)
      }
    }
  } catch { /* ignore */ }
  return { shown, suppressed, targetClass }
}

/** 收尾聚合摘要：统计本会话被节流/聚合的告警（按规则计数 + 样本 callId）。 */
export function summarizeSuppressed(events, { limit = 6 } = {}) {
  const by = new Map()
  for (const ev of events || []) {
    if (ev?.kind !== 'warn-suppressed') continue
    const rows = []
    if (Array.isArray(ev.hits) && ev.hits.length) {
      for (const h of ev.hits) {
        const id = h?.ruleId || h?.rule
        if (id) rows.push({ ruleId: String(id), targetClass: String(h?.targetClass || ''), reason: String(h?.suppressReason || '') })
      }
    } else {
      for (const r of Array.isArray(ev.rules) ? ev.rules : []) rows.push({ ruleId: String(r), targetClass: '', reason: '' })
    }
    for (const row of rows) {
      const cur = by.get(row.ruleId) || { ruleId: row.ruleId, count: 0, classes: new Set(), reasons: new Set(), callId: '' }
      cur.count += 1
      if (row.targetClass) cur.classes.add(row.targetClass)
      if (row.reason) cur.reasons.add(row.reason)
      if (!cur.callId && ev.callId) cur.callId = String(ev.callId)
      by.set(row.ruleId, cur)
    }
  }
  return [...by.values()]
    .map((x) => ({ ruleId: x.ruleId, count: x.count, classes: [...x.classes], reasons: [...x.reasons], callId: x.callId }))
    .sort((a, b) => b.count - a.count || a.ruleId.localeCompare(b.ruleId))
    .slice(0, Math.max(1, Number(limit) || 6))
}
