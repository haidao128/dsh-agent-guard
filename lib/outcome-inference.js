// v4.3 P0：AOI（Automatic Outcome Inference）自动证据推断。
// 只消费下游独立信号（工具结果成败、任务收尾自检结果、后续独立检查、同规则会话内复发、
// 控制面显式纠正），绝不使用规则自己的命中自证。输出 auto_tp / auto_fp / uncertain；
// 只有高置信且非 uncertain 的证据带权重进入自动升降阈值，低置信/不确定不进分母。
// 纯同步纯函数，不读写磁盘，不调模型。
export const AOI_DEFAULTS = {
  windowMs: 24 * 60 * 60 * 1000,
  halfLifeDays: 14,
  repeatWindowMs: 30 * 60 * 1000,
  minLabeled: 20,
  minAccuracy: 0.8,
  driftDelta: 0.1,
}

const DAY_MS = 24 * 60 * 60 * 1000
const EXPLICIT_SOURCES = new Set(['human', 'human-annotation', 'control-plane', 'owner', 'panel', 'web', 'user'])
const FAILED_STATES = new Set(['failed', 'fail', 'rejected', 'error'])

function isExplicitSource(source) {
  return EXPLICIT_SOURCES.has(String(source || '').toLowerCase())
}

function keyOf(callId, ruleId) {
  return `${callId}\u0001${ruleId}`
}

function actionOf(kind) {
  if (kind === 'block') return 'block'
  if (kind === 'shadow-hit') return 'shadow'
  return 'warn'
}

function collectHits(events) {
  const hits = new Map()
  for (const ev of events || []) {
    const t = Number(ev?.t) || 0
    if (!['block', 'warn', 'shadow-hit', 'hit', 'warn-suppressed'].includes(ev?.kind)) continue
    const callId = ev.callId || `ev-${ev.eventId || t}`
    const fallback = actionOf(ev.kind)
    const rows = []
    if (Array.isArray(ev.hits) && ev.hits.length) {
      for (const h of ev.hits) {
        const ruleId = h?.ruleId || h?.rule || h?.id
        if (ruleId) rows.push({ ruleId: String(ruleId), action: h?.action || fallback })
      }
    } else if (Array.isArray(ev.rules) && ev.rules.length) {
      for (const r of ev.rules) {
        const ruleId = typeof r === 'string' ? r : (r?.ruleId || r?.rule || r?.id)
        const action = typeof r === 'object' && r?.action ? r.action : fallback
        if (ruleId) rows.push({ ruleId: String(ruleId), action })
      }
    }
    for (const h of rows) {
      const key = keyOf(callId, h.ruleId)
      const prev = hits.get(key)
      if (!prev || t < prev.t) {
        hits.set(key, { key, callId, ruleId: h.ruleId, action: h.action, t, sid: String(ev.sessionId || 'unknown'), eventId: ev.eventId || '' })
      }
    }
  }
  return hits
}

function explicitOutcomes(events) {
  const map = new Map()
  for (const ev of events || []) {
    if (ev?.kind !== 'outcome' || !ev.callId || !ev.ruleId) continue
    const source = String(ev.source || ev.outcome?.source || '')
    if (!isExplicitSource(source)) continue
    const t = Number(ev.t) || 0
    const key = keyOf(ev.callId, ev.ruleId)
    const prev = map.get(key)
    if (!prev || t >= prev.t) map.set(key, { label: String(ev.label || ev.outcome?.label || 'unknown'), t })
  }
  return map
}

function independentSignals(events) {
  const map = new Map()
  for (const ev of events || []) {
    if (ev?.kind !== 'outcome' || !ev.callId || !ev.ruleId) continue
    const source = String(ev.source || ev.outcome?.source || '').toLowerCase()
    if (source !== 'independent-check') continue
    const raw = String(ev.label || ev.outcome?.label || '')
    let label = ''
    if (raw === 'confirmed_fp' || raw === 'suspected_fp' || raw === 'auto_fp') label = 'auto_fp'
    else if (raw === 'confirmed_tp' || raw === 'suspected_tp' || raw === 'auto_tp') label = 'auto_tp'
    if (!label) continue
    const t = Number(ev.t) || 0
    const key = keyOf(ev.callId, ev.ruleId)
    const prev = map.get(key)
    if (!prev || t >= prev.t) map.set(key, { label, t, source })
  }
  return map
}

function taskCloseFailed(ev) {
  if (!ev) return false
  if (Number(ev.failed) > 0) return true
  if (Array.isArray(ev.verify) && ev.verify.some((v) => v && v.ok === false)) return true
  if (Array.isArray(ev.recorded) && ev.recorded.some((r) => r && FAILED_STATES.has(String(r.state || '').toLowerCase()))) return true
  return false
}

/**
 * 推断每个 callId+ruleId 命中的自动证据。
 * respectExplicit=true（默认）时，已被控制面显式 outcome 的键不重复产出（显式优先）。
 * 返回 Map<key, { label, confidence, weight, source:'aoi', ruleId, callId, t, evaluatedAt, evidence }>。
 */
export function inferOutcomes(events, { now = Date.now(), windowMs = AOI_DEFAULTS.windowMs, halfLifeDays = AOI_DEFAULTS.halfLifeDays, repeatWindowMs = AOI_DEFAULTS.repeatWindowMs, respectExplicit = true, ignoreExplicit = false } = {}) {
  const hits = collectHits(events)
  const explicit = explicitOutcomes(events)
  const indep = independentSignals(events)
  const resultsByCall = new Map()
  const closesBySid = new Map()
  for (const ev of events || []) {
    const t = Number(ev?.t) || 0
    if (ev?.kind === 'result' && ev.callId) {
      const list = resultsByCall.get(ev.callId) || []
      list.push({ t, failed: ev.failed === true })
      resultsByCall.set(ev.callId, list)
    } else if (ev?.kind === 'task-close') {
      const sid = String(ev.sessionId || 'unknown')
      const list = closesBySid.get(sid) || []
      list.push({ t, ev })
      closesBySid.set(sid, list)
    }
  }
  for (const list of resultsByCall.values()) list.sort((a, b) => a.t - b.t)
  for (const list of closesBySid.values()) list.sort((a, b) => a.t - b.t)

  const allHits = [...hits.values()].sort((a, b) => a.t - b.t)
  const out = new Map()
  for (const hit of allHits) {
    if (respectExplicit && !ignoreExplicit && explicit.has(hit.key)) continue
    const evidence = []
    const rs = (resultsByCall.get(hit.callId) || []).filter((r) => r.t >= hit.t && r.t <= hit.t + windowMs)
    const failedRes = rs.find((r) => r.failed)
    const okRes = rs.find((r) => !r.failed)
    if (failedRes) evidence.push({ type: 'result-failed', t: failedRes.t })
    if (okRes) evidence.push({ type: 'result-succeeded', t: okRes.t })
    const close = (closesBySid.get(hit.sid) || []).find((c) => c.t >= hit.t && c.t <= hit.t + windowMs)
    const closeFailed = close ? taskCloseFailed(close.ev) : false
    if (close) evidence.push({ type: closeFailed ? 'task-close-failed' : 'task-close-ok', t: close.t })
    const repeated = allHits.some((h) => h.key !== hit.key && h.ruleId === hit.ruleId && h.sid === hit.sid && h.t > hit.t && h.t <= hit.t + repeatWindowMs)
    if (repeated) evidence.push({ type: 'rule-recurrence', windowMs: repeatWindowMs })
    const ind = indep.get(hit.key)
    if (ind) evidence.push({ type: 'independent-check', t: ind.t, label: ind.label })

    let label = 'uncertain'
    let confidence = 'low'
    if (failedRes || ind) {
      if (failedRes && ind && ind.label === 'auto_fp') {
        label = 'uncertain'; confidence = 'medium'; evidence.push({ type: 'conflict', detail: 'result-failed vs independent-fp' })
      } else {
        label = failedRes ? 'auto_tp' : ind.label
        confidence = 'high'
      }
    } else if (closeFailed) {
      const rules = [...(Array.isArray(close.ev.rules) ? close.ev.rules : []), ...(Array.isArray(close.ev.failedRules) ? close.ev.failedRules : [])].map(String)
      label = 'auto_tp'
      confidence = rules.includes(hit.ruleId) ? 'high' : 'medium'
    } else if (repeated) {
      label = 'auto_tp'; confidence = 'medium'
    } else if (okRes) {
      label = 'uncertain'; confidence = 'low'
    } else {
      label = 'uncertain'; confidence = 'low'
    }

    const ageMs = Math.max(0, now - hit.t)
    const weight = confidence === 'high' && label !== 'uncertain'
      ? Math.pow(0.5, ageMs / (Math.max(1, halfLifeDays) * DAY_MS))
      : 0
    out.set(hit.key, {
      label, confidence, weight, source: 'aoi',
      ruleId: hit.ruleId, callId: hit.callId, t: hit.t, evaluatedAt: now,
      evidence,
    })
  }
  return out
}

/** 按规则汇总 AOI 权重（高置信才计权重；uncertain 一律不计）。 */
export function aoiStatsByRule(map) {
  const out = {}
  for (const r of map?.values?.() || []) {
    const s = (out[r.ruleId] ||= { autoTp: 0, autoFp: 0, uncertain: 0, counts: { auto_tp: 0, auto_fp: 0, uncertain: 0 }, details: [] })
    s.counts[r.label] = (s.counts[r.label] || 0) + 1
    if (r.label === 'auto_tp') s.autoTp += r.weight
    else if (r.label === 'auto_fp') s.autoFp += r.weight
    else s.uncertain += 1
    s.details.push({ callId: r.callId, ruleId: r.ruleId, label: r.label, confidence: r.confidence, weight: r.weight, evidence: r.evidence })
  }
  return out
}

/**
 * 用控制面显式标注做校准/防漂移：只看高置信非 uncertain 预测。
 * 低于 minAccuracy 或较基线下跌超过 driftDelta 时，返回需要冻结的规则列表；
 * 冻结由调用方（autonomy）持久化并让这些规则的 AOI 车道降级为观察。
 */
export function calibrateAoi(events, { now = Date.now(), windowMs = AOI_DEFAULTS.windowMs, halfLifeDays = AOI_DEFAULTS.halfLifeDays, repeatWindowMs = AOI_DEFAULTS.repeatWindowMs, minLabeled = AOI_DEFAULTS.minLabeled, minAccuracy = AOI_DEFAULTS.minAccuracy, driftDelta = AOI_DEFAULTS.driftDelta, baseline = null } = {}) {
  const explicit = explicitOutcomes(events)
  const pred = inferOutcomes(events, { now, windowMs, halfLifeDays, repeatWindowMs, ignoreExplicit: true })
  const mapTrue = { confirmed_tp: 'auto_tp', confirmed_fp: 'auto_fp', auto_tp: 'auto_tp', auto_fp: 'auto_fp' }
  const perRule = {}
  let total = 0
  let correct = 0
  let skipped = 0
  const predictedRules = new Set()
  for (const [key, truth] of explicit) {
    const actual = mapTrue[truth.label]
    if (!actual) continue
    const p = pred.get(key)
    if (p && p.label !== 'uncertain' && p.confidence === 'high') predictedRules.add(p.ruleId)
    const truthRule = key.slice(key.lastIndexOf('\u0001') + 1)
    if (!p || p.label === 'uncertain' || p.confidence !== 'high') { skipped += 1; continue }
    const ruleId = p.ruleId || truthRule
    const r = (perRule[ruleId] ||= { labeled: 0, correct: 0, skipped: 0, accuracy: null })
    total += 1
    r.labeled += 1
    if (p.label === actual) { correct += 1; r.correct += 1 } else r.skipped += 0
  }
  for (const r of Object.values(perRule)) r.accuracy = r.labeled > 0 ? r.correct / r.labeled : null
  const accuracy = total > 0 ? correct / total : null
  const frozenRules = []
  for (const [ruleId, r] of Object.entries(perRule)) {
    if (r.labeled < minLabeled || r.accuracy === null) continue
    const dropped = baseline != null && Number.isFinite(Number(baseline)) && (Number(baseline) - r.accuracy) > driftDelta
    if (r.accuracy < minAccuracy || dropped) frozenRules.push(ruleId)
  }
  const overallBad = accuracy !== null && total >= minLabeled && accuracy < minAccuracy
  if (overallBad) {
    for (const id of predictedRules) if (!frozenRules.includes(id)) frozenRules.push(id)
  }
  return { accuracy, labeled: total, correct, skipped, byRule: perRule, frozenRules, minLabeled, minAccuracy, driftDelta, baseline }
}
