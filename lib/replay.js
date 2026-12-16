// 历史账本回放（v4.2 §3）：只对元数据类规则（只依赖 kind/tool/target）可回放；
// 模式类规则依赖 command/内容/参数/read-mtime，历史回放不适用，必须走人工用例库门槛。
// 回放读 ledger 保留期（90 天）内全部轮转文件，按 callId+ruleId 去重并与最新 outcome 关联。
import { readLedgerAll } from './ledger.js'

const DAY_MS = 24 * 60 * 60 * 1000
export const REPLAY_RETENTION_DAYS = 90

// v4.2 §3：元数据类规则只允许依赖 kind/tool/target。G5/G8/G15/G17 等
// 都会依赖 command 解析结果（删除目标、VCS 参数、命令改写路径、变更数量），
// 属于模式类，不能凭历史账本回放升格，必须走 ≥20 条人工用例库。
// 当前内置非硬闸规则没有纯元数据类；保留空表作为扩展点，禁止把命令特征塞回来。
const META_MATCHERS = {}

/** 只落账 kind/tool/target 元数据，不存命令内容、长度或命令解析出的统计值。 */
export function buildFeatureSummary(view) {
  return {
    kind: String(view?.kind || 'other'),
    tool: String(view?.name || ''),
    targets: (view?.targets || []).slice(0, 8).map((t) => String(t).slice(0, 300)),
  }
}

/** 规则可回放分类：l4/pattern 规则为模式类，只能走人工用例库；无 pattern 的元数据规则才可回放。 */
export function replayClassOf(ruleId, rule = null) {
  const id = String(ruleId || '')
  if (rule?.pattern || id.startsWith('l4-')) {
    return { replayable: false, replayClass: 'pattern', reason: '模式类规则依赖 command/内容/参数/read-mtime，历史回放不适用；需 ≥20 条人工用例库' }
  }
  if (META_MATCHERS[id]) return { replayable: true, replayClass: 'metadata', reason: 'ok' }
  return { replayable: false, replayClass: 'pattern', reason: '非元数据类规则，历史回放不适用' }
}

const CONFIRMED = new Set(['confirmed_tp', 'confirmed_fp', 'missed'])
const EXPLICIT_SOURCES = new Set(['human', 'human-annotation', 'control-plane', 'owner', 'panel', 'web', 'user'])
function effectiveLabel(o) {
  if (!o) return 'unknown'
  const raw = String(o.label || 'unknown')
  if (!CONFIRMED.has(raw) && raw !== 'suspected_tp' && raw !== 'suspected_fp') return 'unknown'
  if (EXPLICIT_SOURCES.has(String(o.source || '').toLowerCase())) return raw
  if (raw === 'confirmed_tp') return 'suspected_tp'
  if (raw === 'confirmed_fp') return 'suspected_fp'
  if (raw === 'missed') return 'unknown'
  return raw
}

function outcomesMap(events, to) {
  const map = new Map()
  for (const ev of events || []) {
    const t = Number(ev?.t) || 0
    if (t > to) continue
    if (ev.kind !== 'outcome' || !ev.callId || !ev.ruleId) continue
    const key = `${ev.callId}\u0001${ev.ruleId}`
    const prev = map.get(key)
    if (!prev || t >= prev.t) {
      map.set(key, {
        t,
        label: String(ev.label || ev.outcome?.label || 'unknown'),
        source: String(ev.source || ev.outcome?.source || 'unknown'),
      })
    }
  }
  return map
}

/** 对单条元数据规则做历史回放（events 为保留期内全部轮转账本事件）。 */
export function replayRule(ruleId, { events = [], now = Date.now(), retentionDays = REPLAY_RETENTION_DAYS, minHits = 20, minTp = 5, rule = null } = {}) {
  const cls = replayClassOf(ruleId, rule)
  const empty = {
    applicable: false, replayClass: cls.replayClass, reason: cls.reason, ruleId,
    from: now - retentionDays * DAY_MS, to: now, retentionDays,
    hits: 0, uniqueCalls: 0, confirmedTp: 0, confirmedFp: 0, missed: 0,
    suspectedTp: 0, suspectedFp: 0, unknown: 0, fpRate: null, coverage: null, ok: false,
  }
  if (!cls.replayable) return empty
  const matcher = META_MATCHERS[ruleId]
  const from = now - retentionDays * DAY_MS
  const outcomes = outcomesMap(events, now)
  const seen = new Set()
  const counts = { hits: 0, confirmedTp: 0, confirmedFp: 0, missed: 0, suspectedTp: 0, suspectedFp: 0, unknown: 0 }
  for (const ev of events || []) {
    const t = Number(ev?.t) || 0
    if (t < from || t > now) continue
    if (ev.kind !== 'block' && ev.kind !== 'warn' && ev.kind !== 'shadow-hit' && ev.kind !== 'hit') continue
    if (!ev.callId || !ev.featureSummary || typeof ev.featureSummary !== 'object') continue
    if (!matcher(ev.featureSummary)) continue
    const key = `${ev.callId}\u0001${ruleId}`
    if (seen.has(key)) continue
    seen.add(key)
    counts.hits += 1
    const o = outcomes.get(key)
    const label = effectiveLabel(o)
    if (label === 'confirmed_tp') counts.confirmedTp += 1
    else if (label === 'confirmed_fp') counts.confirmedFp += 1
    else if (label === 'missed') counts.missed += 1
    else if (label === 'suspected_tp') counts.suspectedTp += 1
    else if (label === 'suspected_fp') counts.suspectedFp += 1
    else counts.unknown += 1
  }
  const denom = counts.confirmedTp + counts.confirmedFp
  const ok = counts.hits >= minHits && counts.confirmedTp >= minTp && counts.confirmedFp === 0 && counts.missed === 0
  return {
    applicable: true, replayClass: 'metadata', reason: ok ? 'ok' : 'evidence-insufficient', ruleId,
    from, to: now, retentionDays, ...counts, uniqueCalls: seen.size,
    fpRate: denom > 0 ? counts.confirmedFp / denom : null,
    coverage: seen.size > 0 ? denom / seen.size : null,
    ok, thresholds: { minHits, minTp, maxFp: 0, maxMissed: 0 },
  }
}

export async function replayRuleFromLedger(ruleId, { now = Date.now(), events = null, ...rest } = {}) {
  const evs = events || await readLedgerAll(REPLAY_RETENTION_DAYS, { now })
  return replayRule(ruleId, { events: evs, now, ...rest })
}

/** 自动升格是否可用历史回放作为覆盖证据（仅元数据类规则）。 */
export function replayCoverage(ruleId, events, now = Date.now(), cfg = {}) {
  return replayRule(ruleId, {
    events, now, retentionDays: REPLAY_RETENTION_DAYS,
    minHits: Number(cfg.upgradeMinHits) || 20,
    minTp: Number(cfg.upgradeMinConfirmedTp) || 5,
  })
}
