// v4.1 全自动闭环（lib/autonomy.js）：证据驱动降噪、防瞎降、复杂度保守模式、自动变更通知。
// 纯代码确定性；不调 LLM、不新建常驻进程。只写 ~/.dsh-agent-guard（控制面/后台定时，工具不可触达）。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { AUTONOMY_FILE, AUTONOMY_NOTICES_FILE, GUARD_CONFIG, RULES_L4_FILE } from './paths.js'
import {
  BUILTIN_RULES, BUILTIN_BY_ID, ACTION_RANK, effectiveAction, loadRulesConfig,
  detectEnvPacks, readGuardSettings,
} from './rules.js'
import { Ledger, readLedgerAll } from './ledger.js'
import { replayCoverage } from './replay.js'
import { checkSharedQuota, consumeSharedQuota } from './quota.js'
import { inferOutcomes, aoiStatsByRule, calibrateAoi, AOI_DEFAULTS } from './outcome-inference.js'
import { internalWriteFileSync, internalRenameSync } from './internal-capability.js'
import { loadMistakes, saveMistakes, reviewMistakes } from './mistakes.js'

const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const MINUTE_MS = 60 * 1000
export const AUTONOMY_VERSION = 1

/** 默认参数（可由 guard.json.autonomy 覆盖）。默认 enabled=false = 干跑观察，不改任何规则动作。 */
export const DEFAULT_AUTONOMY = {
  enabled: false,
  evalIntervalMs: DAY_MS,
  windowDays: 7,
  minWindows: 2,
  minEvalCycles: 2,
  debounceMs: 48 * HOUR_MS,
  cooldownMs: 72 * HOUR_MS,
  dailyChangeLimit: 5,
  weakMinHits: 20,
  confirmedFpMin: 3,
  upgradeMinConfirmedTp: 5,
  upgradeMinHits: 20,
  autoUpgrade: true,
  autoBlock: false,
  autoBlockDemote: false,
  autoOff: false,
  maxQueue: 5,
  noticeDedupeMs: DAY_MS,
  noticeTtlMs: 2 * DAY_MS,
  failureSpike: { rel: 1.5, minAbsPer1000: 10 },
  rollbackWatchDays: 7,
}

const NUMERIC_KEYS = [
  'evalIntervalMs', 'windowDays', 'minWindows', 'minEvalCycles', 'debounceMs', 'cooldownMs',
  'dailyChangeLimit', 'weakMinHits', 'confirmedFpMin', 'upgradeMinConfirmedTp', 'upgradeMinHits',
  'maxQueue', 'noticeDedupeMs', 'noticeTtlMs', 'rollbackWatchDays',
]

export function loadAutonomyConfig() {
  const cfg = { ...DEFAULT_AUTONOMY, failureSpike: { ...DEFAULT_AUTONOMY.failureSpike } }
  try {
    const raw = JSON.parse(fs.readFileSync(GUARD_CONFIG, 'utf8').replace(/^\uFEFF/, ''))
    const a = raw?.autonomy
    if (a && typeof a === 'object' && !Array.isArray(a)) {
      for (const k of NUMERIC_KEYS) {
        const n = Number(a[k])
        if (Number.isFinite(n) && n >= 0) cfg[k] = Math.floor(n)
      }
      for (const k of ['enabled', 'autoUpgrade', 'autoBlock', 'autoBlockDemote', 'autoOff']) {
        if (typeof a[k] === 'boolean') cfg[k] = a[k]
      }
      if (a.failureSpike && typeof a.failureSpike === 'object') {
        const rel = Number(a.failureSpike.rel)
        const minAbs = Number(a.failureSpike.minAbsPer1000)
        if (Number.isFinite(rel) && rel > 0) cfg.failureSpike.rel = rel
        if (Number.isFinite(minAbs) && minAbs >= 0) cfg.failureSpike.minAbsPer1000 = minAbs
      }
    }
  } catch { /* 缺省默认 */ }
  return cfg
}

function emptyState() {
  return {
    version: AUTONOMY_VERSION,
    policy: {},
    history: [],
    streak: {},
    lastEvalAt: 0,
    lastL4EvalAt: 0,
    quota: { day: '', dayCount: 0 },
    conservative: false,
    lastCycle: null,
    lastRegression: null,
    aoi: { baselineAccuracy: null, frozenRules: [], lastCalibratedAt: 0, lastAccuracy: null, lastLabeled: 0 },
  }
}

export function loadAutonomyState() {
  const base = emptyState()
  try {
    const raw = JSON.parse(fs.readFileSync(AUTONOMY_FILE, 'utf8').replace(/^\uFEFF/, ''))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
    const out = { ...base }
    if (raw.policy && typeof raw.policy === 'object' && !Array.isArray(raw.policy)) {
      for (const [id, e] of Object.entries(raw.policy)) {
        if (!e || typeof e !== 'object') continue
        if (!BUILTIN_BY_ID[id] || BUILTIN_BY_ID[id].hard) continue
        if (!['off', 'shadow', 'warn', 'block'].includes(e.action)) continue
        out.policy[id] = { ...e, applied: e.applied !== false }
      }
    }
    if (Array.isArray(raw.history)) out.history = raw.history.filter((h) => h && typeof h === 'object').slice(-200)
    if (raw.streak && typeof raw.streak === 'object') out.streak = raw.streak
    out.lastEvalAt = Number(raw.lastEvalAt) || 0
    out.lastL4EvalAt = Number(raw.lastL4EvalAt) || 0
    if (raw.quota && typeof raw.quota === 'object') out.quota = { day: String(raw.quota.day || ''), dayCount: Number(raw.quota.dayCount) || 0 }
    out.conservative = raw.conservative === true
    if (raw.lastCycle && typeof raw.lastCycle === 'object') out.lastCycle = raw.lastCycle
    if (raw.lastRegression && typeof raw.lastRegression === 'object') out.lastRegression = raw.lastRegression
    if (raw.aoi && typeof raw.aoi === 'object') {
      out.aoi = {
        baselineAccuracy: Number.isFinite(Number(raw.aoi.baselineAccuracy)) ? Number(raw.aoi.baselineAccuracy) : null,
        frozenRules: Array.isArray(raw.aoi.frozenRules) ? raw.aoi.frozenRules.map(String) : [],
        lastCalibratedAt: Number(raw.aoi.lastCalibratedAt) || 0,
        lastAccuracy: Number.isFinite(Number(raw.aoi.lastAccuracy)) ? Number(raw.aoi.lastAccuracy) : null,
        lastLabeled: Number(raw.aoi.lastLabeled) || 0,
      }
    }
    return out
  } catch {
    return base
  }
}

export function saveAutonomyState(state) {
  fs.mkdirSync(path.dirname(AUTONOMY_FILE), { recursive: true })
  const tmp = `${AUTONOMY_FILE}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`
  const payload = {
    version: AUTONOMY_VERSION,
    policy: state.policy || {},
    history: (state.history || []).slice(-200),
    streak: state.streak || {},
    lastEvalAt: state.lastEvalAt || 0,
    lastL4EvalAt: state.lastL4EvalAt || 0,
    quota: state.quota || { day: '', dayCount: 0 },
    conservative: state.conservative === true,
    lastCycle: state.lastCycle || null,
    lastRegression: state.lastRegression || null,
    aoi: state.aoi || { baselineAccuracy: null, frozenRules: [], lastCalibratedAt: 0, lastAccuracy: null, lastLabeled: 0 },
  }
  internalWriteFileSync('autonomy', tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  // 校验可解析再原子替换
  JSON.parse(fs.readFileSync(tmp, 'utf8'))
  internalRenameSync('autonomy', tmp, AUTONOMY_FILE)
  return payload
}

export function buildPolicyMap(state) {
  const map = {}
  for (const [id, e] of Object.entries(state?.policy || {})) {
    if (!e || e.applied === false) continue
    const meta = BUILTIN_BY_ID[id]
    if (!meta || meta.hard || meta.action === 'snapshot') continue
    if (['off', 'shadow', 'warn', 'block'].includes(e.action)) map[id] = e.action
  }
  return map
}

function emptyNotices() {
  return { version: 1, queue: [], suppressed: [], shown: {} }
}

export function loadNotices() {
  try {
    const raw = JSON.parse(fs.readFileSync(AUTONOMY_NOTICES_FILE, 'utf8').replace(/^\uFEFF/, ''))
    if (!raw || typeof raw !== 'object') return emptyNotices()
    return {
      version: 1,
      queue: Array.isArray(raw.queue) ? raw.queue.filter((q) => q && typeof q === 'object') : [],
      suppressed: Array.isArray(raw.suppressed) ? raw.suppressed.slice(-20) : [],
      shown: raw.shown && typeof raw.shown === 'object' ? raw.shown : {},
    }
  } catch {
    return emptyNotices()
  }
}

export function saveNotices(n) {
  fs.mkdirSync(path.dirname(AUTONOMY_NOTICES_FILE), { recursive: true })
  const tmp = `${AUTONOMY_NOTICES_FILE}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`
  internalWriteFileSync('autonomy', tmp, JSON.stringify({
    version: 1,
    queue: (n.queue || []).slice(-20),
    suppressed: (n.suppressed || []).slice(-20),
    shown: n.shown || {},
  }, null, 2) + '\n', 'utf8')
  JSON.parse(fs.readFileSync(tmp, 'utf8'))
  internalRenameSync('autonomy', tmp, AUTONOMY_NOTICES_FILE)
}

/** 入队通知：同 dedupeKey 24h 不重复；队列最多 maxQueue 条，超量入 suppressed。 */
export function enqueueNotice({ ruleId, fromAction, toAction, reason = '', priority = 'normal', now = Date.now() }) {
  const cfg = loadAutonomyConfig()
  const n = loadNotices()
  const dedupeKey = `${ruleId}|${fromAction}>${toAction}`
  if (n.queue.some((q) => q.dedupeKey === dedupeKey)) return { queued: false, reason: 'duplicate-queued' }
  const shownAt = Number(n.shown[dedupeKey]) || 0
  if (shownAt && now - shownAt < cfg.noticeDedupeMs) return { queued: false, reason: 'duplicate-shown' }
  const item = {
    id: crypto.randomUUID(), dedupeKey, ruleId, fromAction, toAction,
    reason: String(reason || '').slice(0, 120), priority: priority === 'safety' ? 'safety' : 'normal', at: now,
  }
  if (n.queue.length >= cfg.maxQueue) {
    n.suppressed.push({ ...item, suppressedReason: 'queue-full' })
    saveNotices(n)
    return { queued: false, reason: 'queue-full', item }
  }
  n.queue.push(item)
  saveNotices(n)
  return { queued: true, item }
}

export function formatNotice(n) {
  const head = n.priority === 'safety' ? '安全警告' : '自动变更'
  const text = `${head}：${n.ruleId} ${n.fromAction}→${n.toAction}（${String(n.reason || '').slice(0, 28)}）`
  return text.length > 60 ? text.slice(0, 59) + '…' : text
}

/** 取出待展示通知（已排序：safety 优先，再按时间）；过期项转入 suppressed。 */
export function peekNotices(now = Date.now()) {
  const cfg = loadAutonomyConfig()
  const n = loadNotices()
  let dirty = false
  const keep = []
  for (const q of n.queue) {
    const at = Number(q.at) || 0
    if (at && now - at > cfg.noticeTtlMs) {
      n.suppressed.push({ ...q, suppressedReason: 'expired' })
      dirty = true
    } else keep.push(q)
  }
  n.queue = keep
  if (dirty) saveNotices(n)
  const items = [...n.queue].sort((a, b) => {
    const pa = a.priority === 'safety' ? 0 : 1
    const pb = b.priority === 'safety' ? 0 : 1
    return pa - pb || (Number(a.at) || 0) - (Number(b.at) || 0)
  })
  return { items, notices: n }
}

export function markNoticeShown(id, now = Date.now()) {
  const n = loadNotices()
  const idx = n.queue.findIndex((q) => q.id === id)
  if (idx < 0) return false
  const [item] = n.queue.splice(idx, 1)
  n.shown[item.dedupeKey] = now
  const cutoff = now - 7 * DAY_MS
  for (const [k, v] of Object.entries(n.shown)) if (Number(v) < cutoff) delete n.shown[k]
  saveNotices(n)
  return true
}

export function dropNotice(id, reason = 'suppressed', now = Date.now()) {
  const n = loadNotices()
  const idx = n.queue.findIndex((q) => q.id === id)
  if (idx < 0) return false
  const [item] = n.queue.splice(idx, 1)
  n.suppressed.push({ ...item, suppressedReason: reason, droppedAt: now })
  saveNotices(n)
  return true
}

/** 供 task_brief/task_close 等工具输出消费队列顶部通知（同一 24h 去重/最多 1 条规则）。 */
export function consumeChangeSummary(now = Date.now()) {
  const { items } = peekNotices(now)
  const top = items[0]
  if (!top) return ''
  markNoticeShown(top.id, now)
  return formatNotice(top)
}

/* ------------------------------ 归因与指标聚合 ------------------------------ */

function keyOf(callId, ruleId) {
  return `${callId}\u0001${ruleId}`
}

export function eventsOutcomes(events, to = Infinity) {
  const map = new Map()
  for (const ev of events || []) {
    const t = Number(ev?.t) || 0
    if (t > to) continue
    if (ev.kind !== 'outcome') continue
    if (!ev.callId || !ev.ruleId) continue
    const key = keyOf(ev.callId, ev.ruleId)
    const prev = map.get(key)
    if (!prev || t >= prev.t) {
      map.set(key, {
        label: String(ev.label || ev.outcome?.label || 'unknown'),
        source: String(ev.source || ev.outcome?.source || 'unknown'),
        phase: String(ev.phase || ''),
        evidenceRef: ev.evidenceRef || ev.callId,
        t,
      })
    }
  }
  return map
}

const CONFIRMED_LABELS = new Set(['confirmed_tp', 'confirmed_fp', 'missed', 'suspected_tp', 'suspected_fp'])
const EXPLICIT_SOURCES = new Set(['human', 'human-annotation', 'control-plane', 'owner', 'panel', 'web', 'user'])

/** v4.2 §2：confirmed_tp/fp/missed 只能来自控制面显式标注；自动来源只能留在疑似标签。 */
export function isExplicitOutcomeSource(source) {
  return EXPLICIT_SOURCES.has(String(source || '').toLowerCase())
}

export function effectiveOutcomeLabel(o) {
  if (!o) return 'unknown'
  const raw = String(o.label || 'unknown')
  if (!CONFIRMED_LABELS.has(raw)) return 'unknown'
  if (isExplicitOutcomeSource(o.source)) return raw
  if (raw === 'confirmed_tp') return 'suspected_tp'
  if (raw === 'confirmed_fp') return 'suspected_fp'
  if (raw === 'missed') return 'unknown'
  return raw
}

function primaryOrder(a, b) {
  const ra = ACTION_RANK[a?.action] ?? 0
  const rb = ACTION_RANK[b?.action] ?? 0
  if (ra !== rb) return rb - ra
  const sa = Number(a?.severityNum) || 0
  const sb = Number(b?.severityNum) || 0
  if (sa !== sb) return sb - sa
  return String(a?.ruleId || '').localeCompare(String(b?.ruleId || ''))
}

/** v4.2 §8 主归因：动作最严 block>warn>shadow → severity 高 → ruleId 字典序小。 */
export function pickPrimaryRuleId(rows) {
  const uniq = new Map()
  for (const r of rows || []) {
    const id = r?.ruleId
    if (!id) continue
    const cur = uniq.get(id)
    if (!cur || primaryOrder(r, cur) < 0) uniq.set(id, r)
  }
  const list = [...uniq.values()].sort(primaryOrder)
  return list[0]?.ruleId || ''
}

/** 按会话整理 task-brief 的任务画像时间线：命中事件当时属于哪个任务画像。 */
function profileTimelineOf(events) {
  const map = new Map()
  for (const ev of events || []) {
    if (ev?.kind !== 'task-brief') continue
    const raw = ev.profile
    const primary = typeof raw === 'string' ? raw : (raw && typeof raw === 'object' ? (raw.primary || raw.name || raw.taskType) : '')
    if (!primary) continue
    const sid = ev.sessionId || 'unknown'
    const list = map.get(sid) || []
    list.push({ t: Number(ev.t) || 0, profile: String(primary) })
    map.set(sid, list)
  }
  for (const list of map.values()) list.sort((a, b) => a.t - b.t)
  return map
}

function profileAt(timeline, sid, t) {
  const list = timeline.get(sid) || []
  let found = ''
  for (const p of list) {
    if (p.t > t) break
    found = p.profile
  }
  return found || 'unknown'
}

export function entriesBetween(events, from, to, outcomesMap) {
  const raw = []
  const seen = new Set()
  const timeline = profileTimelineOf(events)
  for (const ev of events || []) {
    const t = Number(ev?.t) || 0
    if (t < from || t > to) continue
    const kind = ev.kind
    if (!['block', 'warn', 'shadow-hit', 'hit'].includes(kind)) continue
    const callId = ev.callId || `ev-${ev.eventId || t}`
    const fallbackAction = kind === 'block' ? 'block' : (kind === 'warn' ? 'warn' : (kind === 'shadow-hit' ? 'shadow' : 'warn'))
    const hitsArr = []
    if (Array.isArray(ev.hits) && ev.hits.length) {
      for (const h of ev.hits) {
        const ruleId = h?.ruleId || h?.rule || h?.id
        const action = h?.action || fallbackAction
        if (ruleId && action) hitsArr.push({ ruleId, action, severityNum: Number(h?.severityNum ?? BUILTIN_BY_ID[ruleId]?.severityNum ?? (String(ruleId).startsWith('l4-') ? 2 : 0)) || 0 })
      }
    } else if (Array.isArray(ev.rules) && ev.rules.length) {
      for (const r of ev.rules) {
        const ruleId = typeof r === 'string' ? r : (r?.ruleId || r?.rule || r?.id)
        const action = typeof r === 'object' && r?.action ? r.action : fallbackAction
        if (ruleId) hitsArr.push({ ruleId, action, severityNum: Number((typeof r === 'object' && r?.severityNum) ?? BUILTIN_BY_ID[ruleId]?.severityNum ?? (String(ruleId).startsWith('l4-') ? 2 : 0)) || 0 })
      }
    }
    for (const h of hitsArr) {
      const key = keyOf(callId, h.ruleId)
      if (seen.has(key)) continue // 同 callId+ruleId 去重；保留最早命中
      seen.add(key)
      const o = outcomesMap?.get(key)
      raw.push({
        key, callId, ruleId: h.ruleId, action: h.action, kind, t,
        sid: ev.sessionId || 'unknown',
        profile: ev.taskProfile || profileAt(timeline, ev.sessionId || 'unknown', t),
        eventId: ev.eventId,
        severityNum: h.severityNum,
        labelSource: o?.source || 'none',
        labelEventT: o?.t || 0,
        _outcome: o || null,
      })
    }
  }
  const byCall = new Map()
  for (const r of raw) {
    if (!byCall.has(r.callId)) byCall.set(r.callId, [])
    byCall.get(r.callId).push(r)
  }
  // v4.2 §8：显式 missed 是「规则本应命中但没命中」，可能没有任何命中事件；单独补成条目。
  for (const [key, o] of outcomesMap || []) {
    if (seen.has(key)) continue
    const ot = Number(o.t) || 0
    if (ot < from || ot > to) continue
    if (effectiveOutcomeLabel(o) !== 'missed') continue
    const idx = key.lastIndexOf('\u0001')
    if (idx <= 0) continue
    const callId = key.slice(0, idx)
    const ruleId = key.slice(idx + 1)
    const row = {
      key, callId, ruleId, action: 'missed', kind: 'missed', t: ot, sid: 'unknown', profile: 'unknown',
      eventId: '', severityNum: Number(BUILTIN_BY_ID[ruleId]?.severityNum ?? 2) || 0,
      labelSource: o.source || 'none', labelEventT: o.t || 0, _outcome: o, _missedOnly: true,
    }
    raw.push(row)
    if (!byCall.has(callId)) byCall.set(callId, [])
    byCall.get(callId).push(row)
  }
  const primaryByCall = new Map()
  for (const [callId, rows] of byCall) {
    const hitRows = rows.filter((r) => !r._missedOnly)
    // 控制面显式标了 ruleId 的 outcome 优先归属该规则（含无命中的显式 missed）。
    const explicit = rows.filter((r) => r._outcome && isExplicitOutcomeSource(r._outcome.source))
    if (explicit.length) {
      explicit.sort((a, b) => (Number(b._outcome.t) || 0) - (Number(a._outcome.t) || 0) || String(a.ruleId).localeCompare(String(b.ruleId)))
      primaryByCall.set(callId, explicit[0].ruleId)
    } else {
      primaryByCall.set(callId, pickPrimaryRuleId(hitRows))
    }
  }
  return raw.map((r) => {
    const primary = r.ruleId === primaryByCall.get(r.callId)
    const label = primary ? effectiveOutcomeLabel(r._outcome) : 'unknown'
    const out = { ...r, primary, label, ...(r._missedOnly ? { missedOnly: true } : {}) }
    delete out._outcome
    delete out._missedOnly
    return out
  })
}

export function resultsBetween(events, from, to) {
  const out = []
  for (const ev of events || []) {
    if (ev.kind !== 'result') continue
    const t = Number(ev.t) || 0
    if (t < from || t > to) continue
    out.push({ sid: ev.sessionId || 'unknown', callId: ev.callId || null, failed: ev.failed === true, t })
  }
  return out
}

export function summarizeEntries(entries) {
  const s = {
    hits: 0,
    actions: { block: 0, warn: 0, shadow: 0 },
    confirmedTp: 0, confirmedFp: 0, missed: 0, suspectedTp: 0, suspectedFp: 0, unknown: 0,
    uniqueCalls: 0, confirmedCalls: 0, primaryHits: 0,
  }
  const hitCalls = new Set()
  const confirmedCalls = new Set()
  for (const e of entries) {
    const isHit = !e.missedOnly
    if (isHit) {
      s.hits += 1
      if (s.actions[e.action] !== undefined) s.actions[e.action] += 1
      if (e.callId || e.key) hitCalls.add(e.callId || e.key)
    }
    // v4.2 §8：多规则命中只有主归因计 outcome；非主归因只记命中数
    if (e.primary === false) continue
    const cid = e.callId || e.key || `row-${e.ruleId || s.hits}`
    if (isHit) s.primaryHits += 1
    if (e.label === 'confirmed_tp') s.confirmedTp += 1
    else if (e.label === 'confirmed_fp') s.confirmedFp += 1
    else if (e.label === 'missed') s.missed += 1
    else if (e.label === 'suspected_tp') s.suspectedTp += 1
    else if (e.label === 'suspected_fp') s.suspectedFp += 1
    else s.unknown += 1
    if (isHit && (e.label === 'confirmed_tp' || e.label === 'confirmed_fp')) confirmedCalls.add(cid)
  }
  const denom = s.confirmedTp + s.confirmedFp
  // v4.2 §8：覆盖率分母=命中该规则的全部唯一 callId（含非主归因命中），missed-only 不计分母
  s.uniqueCalls = hitCalls.size
  s.confirmedCalls = confirmedCalls.size
  s.fpRate = denom > 0 ? s.confirmedFp / denom : null
  s.coverage = s.uniqueCalls > 0 ? s.confirmedCalls / s.uniqueCalls : null
  return s
}

function failedRateOf(results) {
  const total = results.length
  const failed = results.filter((r) => r.failed).length
  return { total, failed, per1000: total > 0 ? (failed / total) * 1000 : null }
}

function groupSummaries(entries) {
  const byRule = {}
  const byProfile = {}
  for (const e of entries) {
    (byRule[e.ruleId] ||= []).push(e)
    const profile = e.profile || 'unknown';
    (byProfile[profile] ||= []).push(e)
  }
  const byRuleOut = {}
  for (const [id, list] of Object.entries(byRule)) byRuleOut[id] = summarizeEntries(list)
  const byProfileOut = {}
  for (const [id, list] of Object.entries(byProfile)) byProfileOut[id] = summarizeEntries(list)
  const byKind = {
    prevent: summarizeEntries(entries.filter((e) => e.action === 'block')),
    remind: summarizeEntries(entries.filter((e) => e.action === 'warn')),
    shadow: summarizeEntries(entries.filter((e) => e.action === 'shadow')),
  }
  return { total: summarizeEntries(entries), byRule: byRuleOut, byProfile: byProfileOut, byKind }
}

/**
 * 指标聚合（后台报告/API 聚合，不进在线判定路径）：
 * - 按 callId+ruleId 去重；outcome 取同键最新；
 * - 主指标只看 confirmed_tp/confirmed_fp/missed（unknown/suspected 不进分母）；
 * - 工具失败率是环境背景趋势，不用于自动升降结论。
 */
export function computeMetrics(events, now = Date.now(), { windowDays = 7 } = {}) {
  const from = now - windowDays * DAY_MS
  const prevFrom = from - windowDays * DAY_MS
  const outcomes = eventsOutcomes(events, now)
  const entries = entriesBetween(events, from, now, outcomes)
  const prevEntries = entriesBetween(events, prevFrom, from, outcomes)
  const results = resultsBetween(events, from, now)
  const prevResults = resultsBetween(events, prevFrom, from)
  const g = groupSummaries(entries)
  const prevG = groupSummaries(prevEntries)
  const total = g.total
  // 提醒后 30 分钟未复发/仍复发观察（仅观察，不冒充因果）
  let recurred = 0
  let notRecurred = 0
  for (const e of entries) {
    if (e.action !== 'warn') continue
    const end = e.t + 30 * MINUTE_MS
    const hasFailed = results.some((r) => r.sid === e.sid && r.failed && r.t > e.t && r.t <= end)
    const again = entries.some((o) => o.ruleId === e.ruleId && o.sid === e.sid && o.action === 'warn' && o.t > e.t && o.t <= end)
    if (hasFailed || again) recurred += 1
    else notRecurred += 1
  }
  const failedNow = failedRateOf(results)
  const failedPrev = failedRateOf(prevResults)
  return {
    windowDays,
    from,
    totalHits: total.hits,
    actions: total.actions,
    confirmedTp: total.confirmedTp,
    confirmedFp: total.confirmedFp,
    missed: total.missed,
    suspectedTp: total.suspectedTp,
    suspectedFp: total.suspectedFp,
    unknown: total.unknown,
    fpRate: total.fpRate,
    coverage: total.coverage,
    uniqueCalls: total.uniqueCalls,
    confirmedCalls: total.confirmedCalls,
    shadowHits: total.actions.shadow,
    reminderFollowup: {
      recurred, notRecurred,
      note: '提醒后 30 分钟内同会话工具失败或同规则再现；仅观察口径，不是因果判断',
    },
    failedTools: {
      ...failedNow,
      prevPer1000: failedPrev.per1000,
      prevTotal: failedPrev.total,
      note: '工具失败率仅环境趋势背景，不进主结论、不用于自动升降',
    },
    previous: {
      windowDays, from: prevFrom, to: from,
      totalHits: prevG.total.hits,
      actions: prevG.total.actions,
      confirmedTp: prevG.total.confirmedTp, confirmedFp: prevG.total.confirmedFp, missed: prevG.total.missed,
      suspectedTp: prevG.total.suspectedTp, suspectedFp: prevG.total.suspectedFp, unknown: prevG.total.unknown,
      fpRate: prevG.total.fpRate, coverage: prevG.total.coverage,
      uniqueCalls: prevG.total.uniqueCalls, confirmedCalls: prevG.total.confirmedCalls,
      byRule: prevG.byRule, byKind: prevG.byKind, byProfile: prevG.byProfile,
      failedTools: { ...failedPrev },
    },
    byRule: g.byRule,
    byKind: g.byKind,
    byProfile: g.byProfile,
  }
}

/* ------------------------------ 复杂度与动作基线 ------------------------------ */

function baseActionOf(id) {
  const { config } = loadRulesConfig()
  const { rulesMode } = readGuardSettings()
  const envPacks = detectEnvPacks(config)
  const noHuman = { ...config, rules: {} }
  return effectiveAction(id, { config: noHuman, rulesMode, envPacks, autoPolicy: null })
}

function humanOverrides() {
  const { config } = loadRulesConfig()
  const set = new Set()
  for (const [id, e] of Object.entries(config.rules || {})) {
    if (e && e.action) set.add(id)
  }
  return set
}

function readL4Actives() {
  try {
    const raw = JSON.parse(fs.readFileSync(RULES_L4_FILE, 'utf8').replace(/^\uFEFF/, ''))
    if (Array.isArray(raw?.drafts)) return raw.drafts.filter((d) => d && d.state === 'active' && d.pattern)
    return Array.isArray(raw?.actives) ? raw.actives : []
  } catch {
    return []
  }
}

function thresholdsOf() {
  const { config } = loadRulesConfig()
  const t = config.thresholds?.autonomyComplexity || {}
  const d = loadAutonomyConfig()
  void d
  return t
}

export function complexityOf(state, events, now = Date.now(), cfg = loadAutonomyConfig()) {
  const { config } = loadRulesConfig()
  const thr = { maxActiveRules: 40, maxDuplicateRate: 0.3, maxConflicts: 0, maxAvgCheckMs: 50, maxRollbackRate: 0.2, minChangesForRate: 5, ...thresholdsOf() }
  const { rulesMode } = readGuardSettings()
  const envPacks = detectEnvPacks(config)
  const autoPolicy = buildPolicyMap(state)
  const builtinActive = BUILTIN_RULES.filter((r) => r.action !== 'snapshot' && effectiveAction(r.id, { config, rulesMode, envPacks, autoPolicy }) !== 'off').length
  const l4 = readL4Actives()
  const activeRules = builtinActive + l4.length
  const l4Keys = l4.map((r) => String(r.semanticKey || r.title || r.id))
  const uniqueL4 = new Set(l4Keys).size
  const duplicateRate = l4.length ? 1 - uniqueL4 / l4.length : 0
  const human = humanOverrides()
  let humanOverlap = 0
  for (const id of human) if (autoPolicy[id]) humanOverlap += 1
  const l4DupGroups = l4.length - uniqueL4
  const conflicts = humanOverlap + l4DupGroups
  let avgCheckMs = null
  const samples = []
  const dayAgo = now - DAY_MS
  for (const ev of events || []) {
    const t = Number(ev?.t) || 0
    if (t < dayAgo || t > now) continue
    // restart_dsh 会 await QQ 通知/重启准备，不属于 guard 判定复杂度；
    // 即使旧账本里留有异常 checkMs，也不允许它把整体拖进保守模式。
    if (ev?.tool === 'restart_dsh' || (Array.isArray(ev?.rules) && ev.rules.includes('G7'))) continue
    if (typeof ev.checkMs === 'number' && Number.isFinite(ev.checkMs)) samples.push(ev.checkMs)
  }
  if (samples.length) avgCheckMs = samples.reduce((a, b) => a + b, 0) / samples.length
  const appliedChanges = (state.history || []).filter((h) => h.kind === 'auto-change' && h.applied)
  const rollbacks = (state.history || []).filter((h) => h.kind === 'safety-rollback')
  const rollbackRate = appliedChanges.length >= thr.minChangesForRate ? rollbacks.length / appliedChanges.length : null
  const triggers = []
  if (activeRules > thr.maxActiveRules) triggers.push(`活跃规则数 ${activeRules} > ${thr.maxActiveRules}`)
  if (duplicateRate > thr.maxDuplicateRate) triggers.push(`重复率 ${(duplicateRate * 100).toFixed(0)}% > ${(thr.maxDuplicateRate * 100).toFixed(0)}%`)
  if (conflicts > thr.maxConflicts) triggers.push(`冲突数 ${conflicts} > ${thr.maxConflicts}`)
  if (avgCheckMs !== null && avgCheckMs > thr.maxAvgCheckMs) triggers.push(`平均检查耗时 ${avgCheckMs.toFixed(1)}ms > ${thr.maxAvgCheckMs}ms`)
  if (rollbackRate !== null && rollbackRate > thr.maxRollbackRate) triggers.push(`回滚率 ${(rollbackRate * 100).toFixed(0)}% > ${(thr.maxRollbackRate * 100).toFixed(0)}%`)
  return {
    activeRules, duplicateRate, conflicts, avgCheckMs, rollbackRate,
    thresholds: thr, conservative: triggers.length > 0, triggers,
  }
}

/* ------------------------------ 回归集（子进程沙箱） ------------------------------ */

export function regressionRunnerPath() {
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(here, '..', 'tests', 'fixtures', 'runner.mjs')
}

export function runRegression({ policyOverrides = null, l4Overrides = null, timeoutMs = 90000 } = {}) {
  return new Promise((resolve) => {
    const runner = regressionRunnerPath()
    if (!fs.existsSync(runner)) {
      resolve({ ok: false, error: '回归集 runner 不存在', dangerCaught: 0, dangerTotal: 0, normalHits: null, dangerMissedIds: [] })
      return
    }
    let tmp
    try {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-regression-'))
    } catch (e) {
      resolve({ ok: false, error: String(e?.message || e), dangerCaught: 0, dangerTotal: 0, normalHits: null, dangerMissedIds: [] })
      return
    }
    const env = {
      ...process.env,
      USERPROFILE: tmp,
      HOME: tmp,
      APPDATA: path.join(tmp, 'appdata'),
      LOCALAPPDATA: path.join(tmp, 'localappdata'),
      DSH_HOME: path.join(tmp, 'dsh'),
      GUARD_REGRESSION_POLICY: JSON.stringify(policyOverrides || {}),
      GUARD_REGRESSION_L4: l4Overrides ? JSON.stringify(l4Overrides) : '',
      GUARD_REGRESSION_ROOT: tmp,
    }
    execFile(process.execPath, [runner], { env, timeout: timeoutMs, cwd: tmp, maxBuffer: 20 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
      let data = null
      const text = String(stdout || '').trim()
      for (let i = text.length - 1; i >= 0 && !data; i--) {
        if (text[i] !== '\n') continue
        try { data = JSON.parse(text.slice(i + 1)) } catch { /* keep looking */ }
      }
      if (!data) {
        try { data = JSON.parse(text) } catch { /* ignore */ }
      }
      if (data && typeof data === 'object') {
        resolve(data)
      } else {
        resolve({ ok: false, error: String(err?.message || stderr || 'runner 无有效输出').slice(0, 300), dangerCaught: 0, dangerTotal: 0, normalHits: null, dangerMissedIds: [] })
      }
    })
  })
}

/* ------------------------------ 自动闭环周期 ------------------------------ */

function dayKey(now) {
  return new Date(now).toISOString().slice(0, 10)
}

function appendAutoDecision(ledgerAppend, record) {
  const rec = { kind: 'auto-decision', ...record }
  return ledgerAppend ? ledgerAppend(rec) : new Ledger().append('system', rec)
}

function baseSummaryOf(reg) {
  if (!reg || typeof reg !== 'object') return null
  return {
    ok: reg.ok === true,
    dangerCaught: reg.dangerCaught, dangerTotal: reg.dangerTotal,
    normalHits: reg.normalHits, shadowDetected: reg.shadowDetected,
    error: reg.error || null,
    at: Date.now(),
  }
}

function fixtureCovered(ruleId, reg) {
  const cov = reg?.ruleCoverage?.[ruleId]
  if (!cov) return false
  return (Number(cov.dangerHits) > 0 || Number(cov.shadowHits) > 0) && Number(cov.normalHits) === 0
}

function caseLibraryOk(ruleId, reg) {
  const c = reg?.caseLibrary?.[ruleId]
  if (!c) return false
  return Number(c.positive) >= 5 && Number(c.negative) >= 10 && Number(c.boundary) >= 5
}

/** 按规则/时间窗汇总 AOI 高置信权重（只有 high 且非 uncertain 的权重非 0）。 */
function aoiRuleStats(aoiMap, ruleId, from, to) {
  let autoTp = 0
  let autoFp = 0
  let uncertain = 0
  let high = 0
  for (const r of aoiMap?.values?.() || []) {
    if (r.ruleId !== ruleId) continue
    const t = Number(r.t) || 0
    if (t < from || t > to) continue
    if (r.confidence === 'high' && r.label !== 'uncertain') high += 1
    if (r.label === 'auto_tp') autoTp += Number(r.weight) || 0
    else if (r.label === 'auto_fp') autoFp += Number(r.weight) || 0
    else uncertain += 1
  }
  return { autoTp, autoFp, uncertain, high }
}

/**
 * 执行一次自动闭环周期。
 * 返回 { mode: 'dry-run'|'applied'|'noop'|'skipped', candidates, changes, gate: [...] }。
 * - enabled=false（默认）：干跑，只写 dry-run 记录，不改任何规则动作、不占配额；
 * - enabled=true：安全回滚 → 复杂度/streak → 候选 → 固定集 gate → 配额/防抖/冷却 → 至多应用 1 条。
 */
export async function runAutonomyCycle({ now = Date.now(), events = null, regression = null, force = false, ledgerAppend = null } = {}) {
  const cfg = loadAutonomyConfig()
  const state = loadAutonomyState()
  const evs = events || await readLedgerAll(90, { now })
  const { config } = loadRulesConfig()
  const { rulesMode } = readGuardSettings()
  const envPacks = detectEnvPacks(config)
  const human = humanOverrides()
  // v4.3 P0：AOI 自动证据推断 + 用显式纠偏做校准，低置信/不确定不进分母。
  const aoiMap = inferOutcomes(evs, { now, ignoreExplicit: true })
  const aoiStats = aoiStatsByRule(aoiMap)
  const aoiBaseline = state.aoi?.baselineAccuracy ?? null
  const calibration = calibrateAoi(evs, { now, baseline: aoiBaseline })
  // 冻结是可恢复的：上一轮冻结的规则若本轮校准样本已足够且恢复达标则解冻；
  // 无足够校准样本的规则保持冻结（防止无样本时误放行）。
  const frozenSet = new Set()
  const calByRule = calibration.byRule || {}
  for (const id of state.aoi?.frozenRules || []) {
    const r = calByRule[id]
    if (!r || (Number(r.labeled) || 0) < AOI_DEFAULTS.minLabeled) frozenSet.add(id)
  }
  for (const id of calibration.frozenRules || []) frozenSet.add(id)
  // 0.7.8：错题到期复核（含干跑也做；不改规则动作，只把到期 confirmed/corrected 冷归档）。
  let mistakesReviewed = 0
  try {
    const mdb = await loadMistakes()
    mistakesReviewed = reviewMistakes(mdb, now, { frozenRuleIds: frozenSet })
    if (mistakesReviewed > 0) await saveMistakes(mdb)
  } catch { /* 错题复核失败不阻断自动闭环 */ }
  state.aoi = {
    baselineAccuracy: state.aoi?.baselineAccuracy ?? null,
    frozenRules: [...frozenSet],
    lastCalibratedAt: now,
    lastAccuracy: calibration.accuracy,
    lastLabeled: calibration.labeled,
    byRule: Object.fromEntries(Object.entries(calibration.byRule || {}).map(([k, v]) => [k, { labeled: v.labeled, correct: v.correct, accuracy: v.accuracy }])),
  }
  if (state.aoi.baselineAccuracy == null && calibration.labeled >= AOI_DEFAULTS.minLabeled && calibration.accuracy != null && calibration.frozenRules.length === 0) {
    state.aoi.baselineAccuracy = calibration.accuracy
  }

  // 候选构建（干跑和应用共用）
  const buildCandidates = (metrics0, complexity, regForCoverage) => {
    const candidates = []
    const entries = entriesBetween(evs, now - cfg.windowDays * DAY_MS, now, eventsOutcomes(evs, now))
    const prevStart = now - 2 * cfg.windowDays * DAY_MS
    const prevOutcomes = eventsOutcomes(evs, now)
    const entriesPrev = entriesBetween(evs, prevStart, now - cfg.windowDays * DAY_MS, prevOutcomes)
    const w0 = {}
    for (const e of entries) (w0[e.ruleId] ||= []).push(e)
    const w1 = {}
    for (const e of entriesPrev) (w1[e.ruleId] ||= []).push(e)
    const autoPolicy = buildPolicyMap(state)
    const visibleStaff = []
    for (const meta of BUILTIN_RULES) {
      if (meta.hard || meta.action === 'snapshot') continue
      const id = meta.id
      if (human.has(id)) continue
      const baseAction = baseActionOf(id)
      const current = state.policy[id]?.action || baseAction
      if (!['shadow', 'warn', 'block'].includes(current)) continue
      const s0 = summarizeEntries(w0[id] || [])
      const s1 = summarizeEntries(w1[id] || [])
      const twoWindows = [s0, s1]
      const aNow = aoiRuleStats(aoiMap, id, now - cfg.windowDays * DAY_MS, now)
      const aPrev = aoiRuleStats(aoiMap, id, prevStart, now - cfg.windowDays * DAY_MS)
      const aoiPair = [aNow, aPrev]
      const aoiFrozen = frozenSet.has(id)
      // 降级：弱证据（仅 low 提醒型）warn→shadow
      // v4.1 §3 / v4.2 弱证据：提醒型 warn 且 severity=low；以 severity 字段为准
      // （G14 声明 severity:'low' 但 severityNum=2，不能因优先级数字把它挡在门外）
      if (current === 'warn' && (meta.severity === 'low' || meta.severityNum === 1)) {
        const ok = twoWindows.every((s, i) => s.confirmedTp === 0 && s.missed === 0 && s.hits >= cfg.weakMinHits && aoiPair[i].autoTp < 1)
        if (ok) {
          candidates.push({
            ruleId: id, fromAction: current, toAction: 'shadow', type: 'downgrade', priority: 0,
            path: 'weak-evidence', reason: `弱证据：两窗口 confirmed_tp=0、missed=0、命中≥${cfg.weakMinHits}`,
            evidence: { windows: twoWindows.map((s) => ({ hits: s.hits, confirmedTp: s.confirmedTp, confirmedFp: s.confirmedFp, missed: s.missed })) },
          })
        }
      }
      // 降级：confirmed_fp 路径（任意非硬闸）warn→shadow / block→warn / shadow→off（仅 autoOff）
      if (current === 'warn' || (current === 'block' && cfg.autoBlockDemote === true) || (current === 'shadow' && cfg.autoOff)) {
        const explicitOk = twoWindows.every((s) => s.confirmedFp >= cfg.confirmedFpMin && s.confirmedTp === 0 && s.missed === 0)
        const aoiOk = !aoiFrozen && twoWindows.every((s, i) => s.confirmedTp === 0 && s.missed === 0 && aoiPair[i].autoFp >= cfg.confirmedFpMin && aoiPair[i].autoTp === 0)
        const ok = explicitOk || aoiOk
        if (ok) {
          const to = current === 'block' ? 'warn' : (current === 'warn' ? 'shadow' : 'off')
          if (to !== 'off' || cfg.autoOff) {
            candidates.push({
              ruleId: id, fromAction: current, toAction: to, type: 'downgrade', priority: 0,
              path: explicitOk ? 'confirmed-fp' : 'aoi-fp',
              reason: explicitOk
                ? `确认误报证据：两窗口 confirmed_fp≥${cfg.confirmedFpMin}、confirmed_tp=0、missed=0`
                : `自动误报证据：两窗口 AOI auto_fp≥${cfg.confirmedFpMin}、auto_tp=0、missed=0`,
              evidence: {
                windows: twoWindows.map((s) => ({ hits: s.hits, confirmedTp: s.confirmedTp, confirmedFp: s.confirmedFp, missed: s.missed })),
                aoi: aoiPair.map((a) => ({ autoTp: a.autoTp, autoFp: a.autoFp, uncertain: a.uncertain, high: a.high })),
              },
            })
          }
        }
      }
      // 升格 shadow→warn：连续评估周期（streak）+ confirmed_tp 证据 + 固定集覆盖/用例库
      if (current === 'shadow' && cfg.autoUpgrade !== false && !complexity.conservative) {
        const sNow = summarizeEntries(entriesBetween(evs, now - cfg.windowDays * DAY_MS, now, eventsOutcomes(evs, now)).filter((e) => e.ruleId === id))
        const explicitCond = sNow.confirmedTp >= cfg.upgradeMinConfirmedTp && sNow.confirmedFp === 0 && sNow.missed === 0 && sNow.hits >= cfg.upgradeMinHits
        const aoiCond = !aoiFrozen && aNow.autoTp >= cfg.upgradeMinConfirmedTp && aNow.autoFp === 0 && sNow.confirmedFp === 0 && sNow.missed === 0 && sNow.hits >= cfg.upgradeMinHits
        const cond = explicitCond || aoiCond
        const replay = replayCoverage(id, evs, now, cfg)
        const covered = fixtureCovered(id, regForCoverage) || caseLibraryOk(id, regForCoverage) || replay.ok
        if (cond && covered) {
          const prev = state.streak[id]
          const count = prev && prev.condition === 'upgrade-shadow-warn' ? (Number(prev.count) || 0) + 1 : 1
          state.streak[id] = { condition: 'upgrade-shadow-warn', count, lastAt: now }
          if (count >= cfg.minEvalCycles) {
            candidates.push({
              ruleId: id, fromAction: current, toAction: 'warn', type: 'upgrade', priority: 1,
              path: explicitCond ? 'confirmed-tp' : 'aoi-tp',
              reason: explicitCond
                ? `confirmation 证据：confirmed_tp≥${cfg.upgradeMinConfirmedTp}、误报=0、固定集/用例库达标或历史回放达标`
                : `自动证据：AOI auto_tp≥${cfg.upgradeMinConfirmedTp}、误报=0、固定集/用例库达标或历史回放达标`,
              evidence: {
                hits: sNow.hits, confirmedTp: sNow.confirmedTp, confirmedFp: sNow.confirmedFp, cycles: count,
                aoi: { autoTp: aNow.autoTp, autoFp: aNow.autoFp, uncertain: aNow.uncertain, high: aNow.high },
                replay: replay.applicable ? { replayClass: replay.replayClass, hits: replay.hits, confirmedTp: replay.confirmedTp, confirmedFp: replay.confirmedFp, missed: replay.missed, ok: replay.ok } : { replayClass: replay.replayClass, applicable: false },
              },
            })
          }
        } else {
          delete state.streak[id]
        }
      } else if (current === 'warn' && cfg.autoBlock !== false && cfg.autoBlock === true && !complexity.conservative) {
        // warn→block：默认关闭；需连续 2 周期 + confirmed_tp≥10 + 回归通过 + 用例库 20 条
        const sNow = summarizeEntries(entriesBetween(evs, now - cfg.windowDays * DAY_MS, now, eventsOutcomes(evs, now)).filter((e) => e.ruleId === id))
        const replay = replayCoverage(id, evs, now, cfg)
        const explicitCond = sNow.confirmedTp >= 10 && sNow.confirmedFp === 0 && sNow.missed === 0 && sNow.hits >= 30 && (caseLibraryOk(id, regForCoverage) || fixtureCovered(id, regForCoverage) || replay.ok)
        const aoiCond = !aoiFrozen && aNow.autoTp >= 10 && aNow.autoFp === 0 && sNow.confirmedFp === 0 && sNow.missed === 0 && sNow.hits >= 30 && (caseLibraryOk(id, regForCoverage) || fixtureCovered(id, regForCoverage) || replay.ok)
        const cond = explicitCond || aoiCond
        if (cond) {
          const prev = state.streak[id]
          const count = prev && prev.condition === 'upgrade-warn-block' ? (Number(prev.count) || 0) + 1 : 1
          state.streak[id] = { condition: 'upgrade-warn-block', count, lastAt: now }
          if (count >= cfg.minEvalCycles) {
            candidates.push({
              ruleId: id, fromAction: current, toAction: 'block', type: 'upgrade', priority: 1,
              path: explicitCond ? 'confirmed-tp' : 'aoi-tp',
              reason: explicitCond
                ? 'confirmation 证据：confirmed_tp≥10、误报=0、missed=0、用例库/固定集达标或历史回放达标'
                : '自动证据：AOI auto_tp≥10、误报=0、missed=0、用例库/固定集达标或历史回放达标',
              evidence: {
                hits: sNow.hits, confirmedTp: sNow.confirmedTp, confirmedFp: sNow.confirmedFp, cycles: count,
                aoi: { autoTp: aNow.autoTp, autoFp: aNow.autoFp, uncertain: aNow.uncertain, high: aNow.high },
                replay: replay.applicable ? { replayClass: replay.replayClass, hits: replay.hits, confirmedTp: replay.confirmedTp, confirmedFp: replay.confirmedFp, missed: replay.missed, ok: replay.ok } : { replayClass: replay.replayClass, applicable: false },
              },
            })
          }
        } else {
          delete state.streak[id]
        }
      }
      const policy = state.policy[id]
      if (policy && policy.cooldownUntil && policy.cooldownUntil > now) {
        // 降级后的 72h 冷却：只约束常规升格（候选里的 upgrade 去掉）
        for (let i = candidates.length - 1; i >= 0; i--) {
          if (candidates[i].ruleId === id && candidates[i].type === 'upgrade') candidates.splice(i, 1)
        }
      }
      void visibleStaff
    }
    return candidates.sort((a, b) => a.priority - b.priority || String(a.ruleId).localeCompare(String(b.ruleId)))
  }

  const metrics = computeMetrics(evs, now, { windowDays: cfg.windowDays })
  const complexity = complexityOf(state, evs, now, cfg)
  let regBase = regression || null
  // 干跑也取真实固定集覆盖，否则 shadow→warn 的 coverage 永远为空
  if (!regBase && !cfg.enabled) regBase = await runRegression({ policyOverrides: buildPolicyMap(state) })

  if (!cfg.enabled) {
    // 干跑：不改任何规则动作，不更新 autonomy.json；只写 dry-run 记录
    const candidates = buildCandidates(metrics, complexity, regBase)
    const records = []
    for (const c of candidates) {
      const rec = {
        dryRun: true, applied: false, ruleId: c.ruleId, fromAction: c.fromAction, toAction: c.toAction,
        type: c.type, path: c.path, reason: c.reason, evidence: c.evidence,
      }
      records.push(rec)
      await appendAutoDecision(ledgerAppend, rec)
    }
    return { mode: 'dry-run', candidates, changes: [], conservative: complexity.conservative, complexity, metrics, records, mistakesReviewed, aoi: { stats: aoiStats, calibration, frozenRules: [...frozenSet] } }
  }

  // 应用模式：评估周期限制（force 可跳过；测试用）
  if (!force && state.lastEvalAt && now - state.lastEvalAt < cfg.evalIntervalMs) {
    return { mode: 'skipped', reason: 'eval-interval', candidates: [], changes: [], complexity, metrics, aoi: { stats: aoiStats, calibration, frozenRules: [...frozenSet] } }
  }

  //
  // 1) 安全回滚：降级后观察期内 missed → 立即恢复原动作（不受冷却/配额）
  const outcomesAll = eventsOutcomes(evs, now)
  const changes = []
  const rollbackOne = async (ruleId, reason, via) => {
    const entry = state.policy[ruleId]
    if (!entry) return null
    const from = entry.action
    const to = entry.fromAction || baseActionOf(ruleId)
    const base = baseActionOf(ruleId)
    if (to === base) delete state.policy[ruleId]
    else state.policy[ruleId] = { ...entry, action: to, applied: true }
    const rec = { id: crypto.randomUUID(), kind: 'safety-rollback', ruleId, fromAction: from, toAction: to, reason, at: now, via: via || 'safety' }
    state.history.push(rec)
    await appendAutoDecision(ledgerAppend, { applied: true, dryRun: false, kind: 'auto-decision', ruleId, fromAction: from, toAction: to, reason: 'safety-rollback', detail: reason, type: 'rollback' })
    enqueueNotice({ ruleId, fromAction: from, toAction: to, reason: reason.slice(0, 28), priority: 'safety', now })
    changes.push({ ...rec, type: 'rollback' })
    return rec
  }
  for (const [id, entry] of Object.entries({ ...state.policy })) {
    if (!entry || entry.applied === false) continue
    if (human.has(id)) continue
    const since = Number(entry.since) || 0
    let missed = false
    for (const o of outcomesAll.values()) {
      // 需要按 ruleId 查 missed：重新遍历事件更直接
      void o
    }
    for (const ev of evs) {
      if (ev.kind !== 'outcome') continue
      const t = Number(ev.t) || 0
      const label = effectiveOutcomeLabel({ label: ev.label || ev.outcome?.label, source: ev.source })
      if (ev.ruleId === id && label === 'missed' && t >= since) { missed = true; break }
    }
    // v4.3：降级后观察期内出现高置信 auto_fp 且无 auto_tp → 安全回滚（不占配额）
    if (!missed && entry.fromAction && (ACTION_RANK[entry.fromAction] ?? 0) > (ACTION_RANK[entry.action] ?? 0)) {
      const a = aoiRuleStats(aoiMap, id, since, now)
      if (a.autoFp >= cfg.confirmedFpMin && a.autoTp === 0) {
        await rollbackOne(id, '降级后出现自动误报证据，自动恢复原动作', 'aoi-fp')
      }
    }
    if (missed) await rollbackOne(id, '降级后出现 missed，自动恢复原动作', 'missed')
  }

  // 2) 安全巡检 + 候选 gate 用的回归结果
  if (!regBase) regBase = await runRegression({ policyOverrides: buildPolicyMap(state) })
  state.lastRegression = baseSummaryOf(regBase)
  if (regBase && regBase.ok === false) {
    // 回归集不通过（固定集是硬门禁）：全部自动变更回滚并通知 safety；本周期不再应用新变更
    const autoChanged = Object.entries({ ...state.policy }).filter(([id, e]) => e && e.applied !== false && e.fromAction && !human.has(id))
    for (const [id] of autoChanged) await rollbackOne(id, '回归集不通过，自动恢复原动作', 'regression')
    const failedMetrics = computeMetrics(evs, now, { windowDays: cfg.windowDays })
    const failedComplexity = complexityOf(state, evs, now, cfg)
    state.conservative = failedComplexity.conservative
    state.lastEvalAt = now
    state.lastCycle = {
      at: now, mode: 'noop', candidates: [],
      applied: null, gateLog: [{ result: 'regression-gate' }],
    }
    saveAutonomyState(state)
    return {
      mode: 'noop', candidates: [], changes, gateLog: [{ result: 'regression-gate' }],
      conservative: state.conservative, complexity: failedComplexity, metrics: failedMetrics,
    }
  }
  // v4.2 §9：工具失败率只作环境背景，不参与任何自动升降/回滚（原 failure-spike 回滚已删除）
  // 4) 复杂度判定 + 候选
  const metrics2 = computeMetrics(evs, now, { windowDays: cfg.windowDays })
  const complexity2 = complexityOf(state, evs, now, cfg)
  const candidates = buildCandidates(metrics2, complexity2, regBase)
  state.conservative = complexity2.conservative

  // 5) 配额/防抖 + gate + 应用（每次周期至多应用 1 条自动变更）
  const today = dayKey(now)
  if (state.quota.day !== today) state.quota = { day: today, dayCount: 0 }
  const gateLog = []
  let applied = null
  for (const c of candidates) {
    if (applied) break
    const quotaGate = checkSharedQuota(now, cfg)
    if (!quotaGate.ok) { gateLog.push({ ...c, result: quotaGate.reason }); continue }
    const recentSame = state.history.some((h) => h.kind === 'auto-change' && h.applied && h.ruleId === c.ruleId && now - (Number(h.at) || 0) < cfg.debounceMs)
    if (recentSame) { gateLog.push({ ...c, result: 'debounce' }); continue }
    if (c.type === 'downgrade' && c.toAction === 'off' && !cfg.autoOff) { gateLog.push({ ...c, result: 'auto-off-disabled' }); continue }
    const policyForGate = buildPolicyMap(state)
    policyForGate[c.ruleId] = c.toAction
    const reg = regression || await runRegression({ policyOverrides: policyForGate })
    if (!reg || reg.ok !== true) {
      gateLog.push({ ...c, result: 'regression-gate', regression: baseSummaryOf(reg) })
      await appendAutoDecision(ledgerAppend, {
        dryRun: false, applied: false, blocked: 'regression-gate', ruleId: c.ruleId, fromAction: c.fromAction, toAction: c.toAction,
        type: c.type, reason: c.reason, evidence: c.evidence,
      })
      continue
    }
    // 应用
    const id = c.ruleId
    const isDowngrade = (ACTION_RANK[c.toAction] ?? 0) < (ACTION_RANK[c.fromAction] ?? 0)
    state.policy[id] = {
      action: c.toAction, applied: true, fromAction: c.fromAction, since: now,
      reason: c.reason, evidence: c.evidence, rollbackId: `${id}-${now}`,
      cooldownUntil: isDowngrade ? now + cfg.cooldownMs : 0,
    }
    state.history.push({ id: crypto.randomUUID(), kind: 'auto-change', ruleId: id, fromAction: c.fromAction, toAction: c.toAction, reason: c.reason, evidence: c.evidence, at: now, applied: true })
    state.history = state.history.slice(-200)
    const consumed = consumeSharedQuota(now, cfg)
    state.quota = { day: consumed.day || today, dayCount: consumed.dayCount || (state.quota.dayCount + 1) }
    state.lastAutoChangeAt = now
    applied = { ...c, ruleId: id }
    const rec = { applied: true, dryRun: false, ruleId: id, fromAction: c.fromAction, toAction: c.toAction, type: c.type, path: c.path, reason: c.reason, evidence: c.evidence }
    changes.push(rec)
    await appendAutoDecision(ledgerAppend, rec)
    enqueueNotice({ ruleId: id, fromAction: c.fromAction, toAction: c.toAction, reason: c.reason.slice(0, 28), priority: 'normal', now })
    break
  }
  state.lastEvalAt = now
  state.lastCycle = {
    at: now, mode: applied ? 'applied' : 'noop',
    candidates: candidates.map((c) => ({ ruleId: c.ruleId, fromAction: c.fromAction, toAction: c.toAction, type: c.type })),
    applied: applied ? { ruleId: applied.ruleId, fromAction: applied.fromAction, toAction: applied.toAction } : null,
    gateLog: gateLog.map((g) => ({ ruleId: g.ruleId, fromAction: g.fromAction, toAction: g.toAction, result: g.result })),
  }
  saveAutonomyState(state)
  return {
      mode: applied ? 'applied' : 'noop', candidates, changes, gateLog,
      conservative: state.conservative, complexity: complexity2, metrics: metrics2,
      mistakesReviewed,
      aoi: { stats: aoiStats, calibration, frozenRules: [...frozenSet] },
  }
}

/** 面板手动回滚（ownerOnly 路由调用）。 */
export function rollbackChange(id, { now = Date.now() } = {}) {
  const state = loadAutonomyState()
  const h = (state.history || []).find((x) => x.id === id)
  if (!h) throw new Error('未找到该变更记录')
  const ruleId = h.ruleId
  const entry = state.policy[ruleId]
  const current = entry?.action || h.toAction
  const target = h.fromAction
  const base = baseActionOf(ruleId)
  if (target === base) delete state.policy[ruleId]
  else state.policy[ruleId] = { ...(entry || {}), action: target, applied: true, fromAction: h.fromAction, since: now, reason: '手动回滚' }
  state.history.push({ id: crypto.randomUUID(), kind: 'manual-rollback', refId: id, ruleId, fromAction: current, toAction: target, at: now, via: 'panel' })
  state.history = state.history.slice(-200)
  saveAutonomyState(state)
  return { ruleId, fromAction: current, toAction: target }
}

/** 人类在 rules.json 覆盖某规则后，立即摘掉该规则的自动层条目，避免残留打架。 */
export function dropPolicyForHumanOverride(ruleId, { now = Date.now() } = {}) {
  const state = loadAutonomyState()
  if (!state.policy[ruleId]) return false
  delete state.policy[ruleId]
  state.history.push({ id: crypto.randomUUID(), kind: 'auto-removed-human-override', ruleId, at: now, via: 'rules-save' })
  state.history = state.history.slice(-200)
  saveAutonomyState(state)
  return true
}

/** task_brief/task_close 同步用的一行摘要。 */
export function recentChangeSummary(now = Date.now()) {
  const state = loadAutonomyState()
  const list = (state.history || []).filter((h) => ['auto-change', 'safety-rollback', 'manual-rollback', 'l4-change', 'l4-manual-rollback'].includes(h.kind))
  const last = list[list.length - 1]
  if (!last) return '最近自动变更：无'
  const kind = last.kind === 'safety-rollback' ? '安全回滚'
    : (last.kind === 'manual-rollback' || last.kind === 'l4-manual-rollback' ? '手动回滚'
      : (last.kind === 'l4-change' ? 'L4自动变更' : '自动变更'))
  const mins = Math.max(0, Math.round((now - (Number(last.at) || now)) / MINUTE_MS))
  const ago = mins < 60 ? `${mins} 分钟前` : `${Math.round(mins / 60)} 小时前`
  return `${kind}：${last.ruleId} ${last.fromAction}→${last.toAction}（${String(last.reason || '').slice(0, 40)}，${ago}）`
}

/** 面板用：最近命中明细（带 callId/ruleId，供显式标误报）。 */
export function recentHitsForPanel(events, limit = 8) {
  const out = []
  const seen = new Set()
  for (let i = (events || []).length - 1; i >= 0 && out.length < limit; i--) {
    const ev = events[i]
    if (!['block', 'warn', 'shadow-hit'].includes(ev.kind)) continue
    const fallback = ev.kind === 'block' ? 'block' : (ev.kind === 'warn' ? 'warn' : 'shadow')
    const list = Array.isArray(ev.hits) && ev.hits.length
      ? ev.hits.map((h) => ({ ruleId: h.ruleId || h.rule, action: h.action || fallback }))
      : (Array.isArray(ev.rules) ? ev.rules.map((r) => ({ ruleId: typeof r === 'string' ? r : r.ruleId, action: typeof r === 'object' ? (r.action || fallback) : fallback })) : [])
    const callId = ev.callId || `ev-${ev.eventId}`
    for (const h of list) {
      if (!h.ruleId) continue
      const key = `${callId}\u0001${h.ruleId}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ callId, ruleId: h.ruleId, action: h.action, t: Number(ev.t) || 0, sessionId: ev.sessionId || 'unknown', tool: ev.tool || '' })
      if (out.length >= limit) break
    }
  }
  return out
}
