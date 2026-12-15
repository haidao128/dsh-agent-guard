// 历史账本回放（v4.1 §7/§10）：只对元数据类规则（kind/tool/target 等可记录特征）可回放；
// 模式类规则依赖 command/内容/参数/read-mtime，历史回放不适用，必须走人工用例库门槛。
// 回放读 ledger 保留期（90 天）内全部轮转文件，按 callId+ruleId 去重并与最新 outcome 关联。
import os from 'node:os'
import { readLedgerAll } from './ledger.js'
import { normPath, under, QQBOT_WORKSPACE } from './paths.js'

const DAY_MS = 24 * 60 * 60 * 1000
export const REPLAY_RETENTION_DAYS = 90

// 仅依赖元数据（kind/tool/target 与从目标/命令结构提取的布尔特征）的规则可回放。
const META_MATCHERS = {
  G5: (f) => f.kind === 'command' && Number(f.riskyDeleteCount) > 0,
  G8: (f) => f.kind === 'command' && (f.vcsForcePush === true || f.vcsResetHard === true || f.vcsCleanForce === true),
  G15: (f) => (f.kind === 'write' || f.kind === 'edit' || f.kind === 'command') && Number(f.outsideWriteCount) > 0,
  G17: (f) => f.kind === 'command' && Number(f.mutatedCount) >= (Number(f.bulkLimit) || 5),
}

function isTmpLike(p) {
  const n = normPath(String(p || ''))
  return /\/(tmp|temp|node_modules)\//.test(n) || /\.(tmp|log)$/.test(n)
}

function workspaceRoots(workspace) {
  const roots = []
  if (workspace) roots.push(workspace)
  try { roots.push(process.cwd()) } catch { /* ignore */ }
  if (QQBOT_WORKSPACE) roots.push(QQBOT_WORKSPACE)
  return roots.filter(Boolean)
}

function isOutsideWorkspace(p, roots) {
  try {
    if (under(p, os.tmpdir())) return false
  } catch { /* ignore */ }
  return !roots.some((root) => {
    try { return under(p, root) } catch { return false }
  })
}

/** 从判定视图提取可落账的特征摘要（不存原文命令/文件内容，降低泄露面）。 */
export function buildFeatureSummary(view, { workspace = '', bulkLimit = 5 } = {}) {
  const cmd = String(view?.command || '')
  const del = Array.isArray(view?.mutated?.del) ? view.mutated.del : []
  const wr = Array.isArray(view?.mutated?.wr) ? view.mutated.wr : []
  const roots = workspaceRoots(workspace)
  const riskyDel = del.filter((p) => !isTmpLike(p))
  const outsideWrites = []
  if (view?.kind === 'write' || view?.kind === 'edit') {
    for (const p of view?.targets || []) {
      if (!isTmpLike(p) && isOutsideWorkspace(p, roots)) outsideWrites.push(p)
    }
  } else if (view?.kind === 'command') {
    for (const p of wr) {
      if (!isTmpLike(p) && isOutsideWorkspace(p, roots)) outsideWrites.push(p)
    }
  }
  const mutated = [...new Set([...del, ...wr].filter((p) => p && !isTmpLike(p)))]
  return {
    kind: String(view?.kind || 'other'),
    tool: String(view?.name || ''),
    targets: (view?.targets || []).slice(0, 8).map((t) => String(t).slice(0, 300)),
    commandLength: cmd.length,
    hasDelete: view?.isDelete === true || del.length > 0,
    deleteCount: del.length,
    riskyDeleteCount: riskyDel.length,
    writeCount: wr.length,
    outsideWriteCount: outsideWrites.length,
    mutatedCount: mutated.length,
    bulkLimit: Number(bulkLimit) || 5,
    vcsForcePush: /\bgit\s+push\b/.test(cmd) && /(--force\b|-f\b)/.test(cmd),
    vcsResetHard: /\bgit\s+reset\s+--hard\b/i.test(cmd),
    vcsCleanForce: /\bgit\s+clean\s+[^\n;&|]*-[a-zA-Z]*f/i.test(cmd),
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

function outcomesMap(events, to) {
  const map = new Map()
  for (const ev of events || []) {
    const t = Number(ev?.t) || 0
    if (t > to) continue
    if (ev.kind !== 'outcome' || !ev.callId || !ev.ruleId) continue
    const key = `${ev.callId}\u0001${ev.ruleId}`
    const prev = map.get(key)
    if (!prev || t >= prev.t) map.set(key, { t, label: String(ev.label || ev.outcome?.label || 'unknown') })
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
    const label = o && CONFIRMED.has(o.label) ? o.label : (o?.label || 'unknown')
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
