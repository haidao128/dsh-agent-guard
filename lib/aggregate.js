// v4.3 P0：账本聚合器。把周期统计、AOI 证据计数、重要 outcome 独立落盘，
// 可幂等重建；原始账本 prune 前先刷新聚合，删除后仍保留窗口外历史统计。
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { LEDGER_DIR, AGGREGATES_FILE, OUTCOMES_ARCHIVE_FILE } from './paths.js'
import { readLedgerAll } from './ledger.js'
import { inferOutcomes } from './outcome-inference.js'
import { internalWriteFile, internalRename, internalRm } from './internal-capability.js'

const DAY_MS = 24 * 60 * 60 * 1000
export const AGGREGATES_VERSION = 1
export const AGGREGATE_RETENTION_DAYS = 365
const MAX_ARCHIVED_OUTCOMES = 50000

function dayOf(t) {
  const n = Number(t) || 0
  return new Date(n).toISOString().slice(0, 10)
}

function readJson(file) {
  try {
    const raw = fsSync.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    const j = JSON.parse(raw)
    return j && typeof j === 'object' ? j : null
  } catch {
    return null
  }
}

async function atomicWrite(file, obj) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  await internalWriteFile('aggregate', tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  JSON.parse(await fs.readFile(tmp, 'utf8'))
  await internalRename('aggregate', tmp, file)
}

function emptyDay() {
  return {
    hits: {}, // ruleId -> { count, block, warn, shadow, suppressed }
    outcomes: {}, // label/source -> count
    aoi: {}, // ruleId -> { auto_tp, auto_fp, uncertain }
    failed: { total: 0, failed: 0 },
  }
}

function addCount(obj, key, n = 1) {
  obj[key] = (Number(obj[key]) || 0) + n
}

/** 纯计算：把一批原始事件聚合到按天桶。导出供单测/显式重建。 */
export function aggregateEventDay(day, events, { now = Date.now(), aoiMap = null } = {}) {
  void day
  const out = emptyDay()
  const aoi = aoiMap || inferOutcomes(events || [], { now, ignoreExplicit: true })
  for (const ev of events || []) {
    if (!ev || typeof ev !== 'object') continue
    const kind = ev.kind
    if (kind === 'result') {
      out.failed.total += 1
      if (ev.failed === true) out.failed.failed += 1
    }
    if (kind === 'outcome') {
      const label = String(ev.label || ev.outcome?.label || 'unknown')
      addCount(out.outcomes, label)
      continue
    }
    if (!['block', 'warn', 'shadow-hit', 'hit', 'warn-suppressed'].includes(kind)) continue
    const fallbackAction = kind === 'block' ? 'block' : (kind === 'shadow-hit' ? 'shadow' : 'warn')
    const hits = []
    if (Array.isArray(ev.hits) && ev.hits.length) {
      for (const h of ev.hits) {
        const ruleId = h?.ruleId || h?.rule || h?.id
        if (ruleId) hits.push({ ruleId: String(ruleId), action: h?.action || fallbackAction })
      }
    } else if (Array.isArray(ev.rules) && ev.rules.length) {
      for (const r of ev.rules) {
        const ruleId = typeof r === 'string' ? r : (r?.ruleId || r?.rule || r?.id)
        if (!ruleId) continue
        const action = typeof r === 'object' && r?.action ? r.action : fallbackAction
        hits.push({ ruleId: String(ruleId), action })
      }
    }
    for (const h of hits) {
      const b = (out.hits[h.ruleId] ||= { count: 0, block: 0, warn: 0, shadow: 0, suppressed: 0 })
      b.count += 1
      if (kind === 'warn-suppressed') b.suppressed += 1
      else if (b[h.action] !== undefined && h.action !== 'suppressed') b[h.action] += 1
    }
  }
  for (const r of aoi.values()) {
    const b = (out.aoi[r.ruleId] ||= { auto_tp: 0, auto_fp: 0, uncertain: 0 })
    if (r.label === 'auto_tp') b.auto_tp += 1
    else if (r.label === 'auto_fp') b.auto_fp += 1
    else b.uncertain += 1
  }
  return out
}

/**
 * 读原始账本 → 按天聚合 → 合并已有聚合（幂等）→ 独立保留 outcome archive。
 * 失败时不抛错、不破坏旧文件（fail-safe）。
 */
export async function refreshAggregatesNow({ now = Date.now(), root = LEDGER_DIR, days = AGGREGATE_RETENTION_DAYS, retentionDays = AGGREGATE_RETENTION_DAYS, events = null } = {}) {
  try {
    const evs = events || await readLedgerAll(days, { root, now })
    const existing = readJson(AGGREGATES_FILE) || { version: AGGREGATES_VERSION, days: {} }
    const mergedDays = { ...(existing.days && typeof existing.days === 'object' ? existing.days : {}) }
    const byDay = new Map()
    const aoiMap = inferOutcomes(evs, { now, ignoreExplicit: true })
    const aoiByDay = new Map()
    for (const r of aoiMap.values()) {
      const d = dayOf(r.t)
      const list = aoiByDay.get(d) || new Map()
      list.set(r.canonicalKey || r.callId + '\u0001' + r.ruleId, r)
      aoiByDay.set(d, list)
    }
    for (const ev of evs) {
      const t = Number(ev?.t) || 0
      if (!t) continue
      const d = dayOf(t)
      const list = byDay.get(d) || []
      list.push(ev)
      byDay.set(d, list)
    }
    for (const [d, list] of byDay) {
      const entries = list.filter((e) => ['block', 'warn', 'shadow-hit', 'hit', 'warn-suppressed', 'result', 'outcome', 'task-close'].includes(e?.kind))
      mergedDays[d] = aggregateEventDay(d, entries, { now, aoiMap: aoiByDay.get(d) || new Map() })
    }
    const cutoffDay = dayOf(now - retentionDays * DAY_MS)
    for (const d of Object.keys(mergedDays)) if (d < cutoffDay) delete mergedDays[d]
    const aggregates = {
      version: AGGREGATES_VERSION,
      updatedAt: now,
      retentionDays,
      days: mergedDays,
    }
    await atomicWrite(AGGREGATES_FILE, aggregates)

    // 独立 outcome archive：除弱怀疑（tool-result suspected_tp）外的 outcome 都独立保留。
    const oldArchive = readJson(OUTCOMES_ARCHIVE_FILE) || { version: 1, outcomes: [] }
    const archMap = new Map()
    for (const o of Array.isArray(oldArchive.outcomes) ? oldArchive.outcomes : []) {
      if (o && o.eventId) archMap.set(String(o.eventId), o)
    }
    let added = 0
    const minT = now - retentionDays * DAY_MS
    for (const ev of evs) {
      if (ev?.kind !== 'outcome') continue
      const label = String(ev.label || ev.outcome?.label || 'unknown')
      const source = String(ev.source || ev.outcome?.source || '')
      if (source === 'tool-result' && label === 'suspected_tp') continue
      const id = ev.eventId || `${ev.t}:${ev.callId}:${ev.ruleId}:${label}:${source}`
      if (archMap.has(String(id))) continue
      archMap.set(String(id), {
        eventId: String(id), t: Number(ev.t) || 0, sessionId: String(ev.sessionId || ''),
        callId: String(ev.callId || ''), ruleId: String(ev.ruleId || ''), label, source,
        phase: String(ev.phase || ''), evidenceRef: String(ev.evidenceRef || '').slice(0, 200),
      })
      added += 1
    }
    const outcomes = [...archMap.values()].filter((o) => (Number(o.t) || 0) >= minT)
      .sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0)).slice(-MAX_ARCHIVED_OUTCOMES)
    await atomicWrite(OUTCOMES_ARCHIVE_FILE, { version: 1, updatedAt: now, outcomes })
    return { ok: true, aggregates, archivedAdded: added, archivedTotal: outcomes.length }
  } catch {
    return { ok: false }
  }
}

export function readAggregates() {
  return readJson(AGGREGATES_FILE)
}

export function readOutcomeArchive() {
  return readJson(OUTCOMES_ARCHIVE_FILE)
}

/** 完全按当前账本重建（清空 days 后重算；outcome archive 仍去重追加）。 */
export async function rebuildAggregates({ now = Date.now(), root = LEDGER_DIR, days = AGGREGATE_RETENTION_DAYS, retentionDays = AGGREGATE_RETENTION_DAYS } = {}) {
  try { await internalRm('aggregate', AGGREGATES_FILE, { force: true }) } catch { /* ignore */ }
  return refreshAggregatesNow({ now, root, days, retentionDays })
}

let timer = null
/** 追加事件后防抖刷新；失败静默，不阻塞工具调用/账本。 */
export function scheduleAggregateRefresh({ delayMs = 1500 } = {}) {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    refreshAggregatesNow().catch(() => {})
  }, Math.max(0, Number(delayMs) || 0))
  try { if (typeof timer.unref === 'function') timer.unref() } catch { /* ignore */ }
}

export function cancelAggregateRefresh() {
  if (timer) clearTimeout(timer)
  timer = null
}
