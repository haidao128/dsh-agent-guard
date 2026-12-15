// L4 学习进化层（v9.3）：反思三问 → 经验草稿 → 三类归宿（规则 / 检查清单 / 记忆误题）→ 人工确认后生效。
// v9.3 关键变化：不再按命中次数自动转正；统一 semanticKey 去重；规则 pattern 必须人工 confirm；
// 账本回放读取全部轮转文件（90 天内）；报告含 shadow 统计。
import fs from 'node:fs/promises'
import { GUARD_DIR, RULES_L4_FILE, REPORT_FILE } from './paths.js'
import { loadMistakes, mistakeStats, weightOf } from './mistakes.js'
import { readLedgerAll } from './ledger.js'
import {
  computeMetrics, loadAutonomyConfig, loadAutonomyState, recentChangeSummary,
  recentHitsForPanel, complexityOf, eventsOutcomes, loadNotices,
} from './autonomy.js'

const REPORT_DAYS = 7         // 账本统计/报告窗口（卡片「最近 7 天」）
const MAX_RULES = 200
const DESTINATIONS = new Set(['rule', 'checklist', 'mistake'])
const CONFIRM_BY = new Set(['human', 'user', 'owner'])

export async function loadL4() {
  try {
    const raw = await fs.readFile(RULES_L4_FILE, 'utf8')
    const db = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (db && Array.isArray(db.drafts)) return { version: 1, drafts: db.drafts }
  } catch { /* 空库 */ }
  return { version: 1, drafts: [] }
}

export async function saveL4(db) {
  await fs.mkdir(GUARD_DIR, { recursive: true })
  await fs.writeFile(RULES_L4_FILE, JSON.stringify({ version: 1, drafts: db.drafts.slice(-MAX_RULES) }, null, 2), 'utf8')
}

// 可规则化判定：反思结论要像「可执行的一条规则」才起草稿
const RULEABLE_RE = /(以后|每次|必须|禁止|不要再|记得|规则|检查|第一步|先看|先读|别马|得先|一定要)/

function normalizeKey(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').replace(/[，。；：、,.!:;!?！？]+/g, '').trim().slice(0, 120)
}

function guessDestination(t, pattern) {
  if (pattern) return 'rule'
  if (/(检查|核对|确认|验证|自检|对账|清单)/.test(t)) return 'checklist'
  return 'mistake'
}

export function extractDraftCandidate(improve) {
  const t = String(improve || '').trim()
  if (t.length < 12) return null
  if (!RULEABLE_RE.test(t)) return null
  const title = t.replace(/\s+/g, ' ').slice(0, 100)
  const evidence = t.slice(0, 300)
  const destination = guessDestination(t, '')
  return {
    title,
    evidence,
    pattern: '',
    destination,
    semanticKey: 'l4:' + normalizeKey(title),
  }
}

export async function addDraft({ title, evidence = '', pattern = '', destination = '', provenance = null, sessionId = '' }) {
  const db = await loadL4()
  const sid = String(sessionId || provenance?.sessionId || '')
  const cleanPattern = String(pattern || '').trim()
  const dest = DESTINATIONS.has(destination) ? destination : guessDestination(title, cleanPattern)
  const semanticKey = 'l4:' + normalizeKey(title)
  const dup = db.drafts.find((d) => d.state !== 'rejected' && (
    (d.semanticKey && d.semanticKey === semanticKey) ||
    normalizeKey(d.title) === normalizeKey(title)
  ))
  if (dup) {
    if (sid) {
      if (!Array.isArray(dup.supportSessions)) dup.supportSessions = []
      if (!dup.supportSessions.includes(sid)) {
        dup.supportSessions.push(sid)
        dup.supportCount = dup.supportSessions.length
        await saveL4(db)
      }
    }
    return { draft: dup, duplicate: true }
  }
  const now = new Date()
  const id = 'l4-' + now.getTime().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
  const draft = {
    id, title, evidence: String(evidence || ''), pattern: cleanPattern,
    destination: dest, semanticKey, experienceId: id,
    action: 'warn', state: 'draft',
    createdAt: now.toISOString(), promotedAt: null,
    hits: 0, falsePositives: 0,
    provenance: provenance && typeof provenance === 'object' ? provenance : null,
    supportSessions: sid ? [sid] : [],
    supportCount: sid ? 1 : 0,
  }
  db.drafts.push(draft)
  await saveL4(db)
  return { draft, duplicate: false }
}

/** 人工确认（只有人类经卡片页/接口能调用）。规则归宿必须有 pattern。 */
export async function confirmDraft(id, { by = 'human' } = {}) {
  if (!CONFIRM_BY.has(String(by))) throw new Error('仅允许人工确认')
  const db = await loadL4()
  const d = db.drafts.find((x) => x.id === id)
  if (!d) throw new Error('草稿不存在')
  if (d.state === 'rejected') throw new Error('草稿已被忽略')
  if (d.destination === 'rule' && !String(d.pattern || '').trim()) throw new Error('规则归宿需要匹配 pattern')
  // 同 semanticKey 只保留一个 active，避免重复规则同时生效
  for (const other of db.drafts) {
    if (other.id === d.id) continue
    if (other.state === 'active' && other.semanticKey && other.semanticKey === d.semanticKey) {
      other.state = 'rejected'
      other.rejectedAt = new Date().toISOString()
      other.rejectedReason = 'superseded'
    }
  }
  d.state = 'active'
  d.promotedAt = new Date().toISOString()
  d.confirmedBy = 'human'
  await saveL4(db)
  return d
}

export async function rejectDraft(id) {
  const db = await loadL4()
  const d = db.drafts.find((x) => x.id === id)
  if (!d) throw new Error('草稿不存在')
  d.state = 'rejected'
  d.rejectedAt = new Date().toISOString()
  await saveL4(db)
  return d
}

export async function setDraftDestination(id, destination) {
  if (!DESTINATIONS.has(destination)) throw new Error('未知归宿')
  const db = await loadL4()
  const d = db.drafts.find((x) => x.id === id)
  if (!d) throw new Error('草稿不存在')
  d.destination = destination
  await saveL4(db)
  return d
}

/** 已转正/人工确认的 L4 规则（evaluate 用）。 */
export function activeRules(db) {
  return (db.drafts || []).filter((d) => d.state === 'active' && d.pattern)
}

/** 读最近 days 天全部会话账本（含轮转文件，按 t 升序，sessionId 用文件名补）。 */
export async function readAllLedger(days = REPORT_DAYS, now = Date.now()) {
  const events = await readLedgerAll(days, { now })
  for (const e of events) {
    if (!e.sessionId) e.sessionId = ''
  }
  return events.sort((a, b) => (a.t || 0) - (b.t || 0))
}

/** 统计草稿的命中与确认误报（v4.1：按 callId+ruleId 去重，误报=人工 confirmed_fp）。 */
function statsFor(events) {
  const outcomes = eventsOutcomes(events)
  const per = new Map()
  const seen = new Set()
  for (const e of events) {
    if (e.kind !== 'l4-warn' || !Array.isArray(e.rules)) continue
    const callId = e.callId || `ev-${e.eventId || e.t}`
    for (const ruleId of e.rules) {
      const key = `${callId}\u0001${ruleId}`
      if (seen.has(key)) continue
      seen.add(key)
      const p = per.get(ruleId) || { hits: 0, fp: 0 }
      p.hits++
      const o = outcomes.get(key)
      if (o && o.label === 'confirmed_fp') p.fp++
      per.set(ruleId, p)
    }
  }
  return per
}

/**
 * v9.3：草稿统计刷新（不再自动转正/降级）。
 * 保留 autoPromote 名称供旧调用兼容，但只更新 hits/falsePositives；转正必须人工 confirmDraft。
 */
export async function autoPromote(now = Date.now()) {
  const db = await loadL4()
  const events = await readAllLedger(REPORT_DAYS, now)
  const obs = statsFor(events)
  let changed = false
  for (const d of db.drafts) {
    if (d.state !== 'draft' && d.state !== 'active') continue
    const s = obs.get(d.id)
    if (s) {
      if (d.hits !== s.hits || d.falsePositives !== s.fp) {
        d.hits = s.hits
        d.falsePositives = s.fp
        changed = true
      }
    }
  }
  if (changed) await saveL4(db)
  return db
}

/** 护栏报告（卡片页数据源）：规则统计 / 最近拦截告警 / 错题权重榜 / shadow 观察统计。 */
export async function buildReport(now = Date.now()) {
  const days = REPORT_DAYS
  const autonomyCfg = loadAutonomyConfig()
  const windowDays = Number(autonomyCfg.windowDays) || days
  const events = await readAllLedger(Math.max(days, windowDays * 2), now)
  const metrics = computeMetrics(events, now, { windowDays })
  const autonomyState = loadAutonomyState()
  const complexity = complexityOf(autonomyState, events, now, autonomyCfg)
  const blocks = events.filter((e) => e.kind === 'block')
  const warns = events.filter((e) => e.kind === 'warn')
  const warnsSuppressed = events.filter((e) => e.kind === 'warn-suppressed')
  const shadowEvents = events.filter((e) => e.kind === 'shadow-hit')
  const annotations = events.filter((e) => e.kind === 'annotation')
  const l4hits = events.filter((e) => e.kind === 'l4-warn')
  const fails = events.filter((e) => e.kind === 'result' && e.failed)
  const byRule = new Map()
  for (const e of [...blocks, ...warns, ...l4hits]) {
    const rs = e.rules || (e.ruleId ? [e.ruleId] : [])
    for (const r of rs) byRule.set(r, (byRule.get(r) || 0) + 1)
  }
  const shadowByRule = new Map()
  for (const e of shadowEvents) {
    const rs = e.rules || (e.ruleId ? [e.ruleId] : [])
    for (const r of rs) shadowByRule.set(r, (shadowByRule.get(r) || 0) + 1)
  }
  const perDay = new Map()
  for (const e of [...blocks, ...warns]) {
    const key = new Date(e.t).toISOString().slice(0, 10)
    perDay.set(key, (perDay.get(key) || 0) + 1)
  }
  const db = await loadL4()
  const mk = await loadMistakes()
  const mks = mistakeStats(mk, now)
  const top = mk.records
    .filter((r) => r.state === 'confirmed')
    .map((r) => ({ ...r, W: weightOf(r, now) }))
    .sort((a, b) => b.W - a.W)
    .slice(0, 5)
  const drafts = db.drafts.filter((d) => d.state === 'draft')
  const actives = db.drafts.filter((d) => d.state === 'active')
  const rejected = db.drafts.filter((d) => d.state === 'rejected')
  const backlog = db.drafts.filter((d) => d.destination !== 'rule' && d.state === 'active')
  const lines = []
  lines.push(`# dsh-agent-guard 护栏报告（最近 ${REPORT_DAYS} 天）`)
  lines.push('')
  lines.push(`- 拦截：${blocks.length} · 告警：${warns.length} · 已抑制告警：${warnsSuppressed.length} · shadow 命中：${shadowEvents.length} · 人工标注：${annotations.length} · 失败调用：${fails.length} · L4 命中：${l4hits.length}`)
  lines.push(`- 规则命中：${[...byRule.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([r, c]) => `${r}×${c}`).join(' · ') || '无'}`)
  lines.push(`- shadow 分布：${[...shadowByRule.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([r, c]) => `${r}×${c}`).join(' · ') || '无'}`)
  lines.push(`- 每日告警/拦截趋势：${[...perDay.entries()].sort().map(([d, c]) => `${d.slice(5)}:${c}`).join(' ') || '无'}`)
  lines.push(`- 错题：${mks.total} 条（未整改 ${mks.confirmed} · 待确认 ${mks.suspected} · 已改正 ${mks.corrected} · 已归档 ${mks.archived}）`)
  lines.push('')
  lines.push(`## 效果指标（最近 ${windowDays} 天，按 callId+ruleId 去重）`)
  lines.push(`- 命中 ${metrics.totalHits}（已确认 Tp ${metrics.confirmedTp} · 已确认 Fp ${metrics.confirmedFp} · missed ${metrics.missed} · 疑似 Tp ${metrics.suspectedTp} · 疑似 Fp ${metrics.suspectedFp} · 未标注 ${metrics.unknown}）`)
  lines.push(`- 误报率（仅已确认）：${metrics.fpRate === null ? '暂无' : (metrics.fpRate * 100).toFixed(1) + '%'} · 覆盖率：${metrics.coverage === null ? '暂无' : (metrics.coverage * 100).toFixed(1) + '%'}`)
  lines.push(`- 分类型：防错型 命中 ${metrics.byKind.prevent.hits} Fp ${metrics.byKind.prevent.confirmedFp} · 提醒型 命中 ${metrics.byKind.remind.hits} Fp ${metrics.byKind.remind.confirmedFp} · shadow 命中 ${metrics.byKind.shadow.hits}`)
  lines.push(`- 背景指标（不用于自动升降）：工具失败率 ${metrics.failedTools.per1000 === null ? '暂无' : metrics.failedTools.per1000.toFixed(1) + '/千次'}（上窗 ${metrics.failedTools.prevPer1000 === null ? '暂无' : metrics.failedTools.prevPer1000.toFixed(1) + '/千次'}）`)
  lines.push(`- 自动闭环：enabled=${autonomyCfg.enabled} · autoUpgrade=${autonomyCfg.autoUpgrade} · autoBlock=${autonomyCfg.autoBlock} · autoOff=${autonomyCfg.autoOff} · 保守模式=${complexity.conservative ? '是（' + complexity.triggers.join('；') + '）' : '否'}`)
  lines.push(`- 最近变更：${recentChangeSummary(now)}`)
  if (top.length) {
    lines.push('')
    lines.push('## 错题权重榜（Top 5，仅未整改）')
    top.forEach((r, i) => lines.push(`${i + 1}. [${r.ruleId}] ${r.type} · W=${Math.round(r.W * 10) / 10} ×${r.count}${r.evidence ? ' · ' + String(r.evidence).slice(0, 50) : ''}`))
  }
  if (mks.corrected || mks.archived) {
    lines.push(`- 不占榜：已改正 ${mks.corrected} 条 · 已归档 ${mks.archived} 条（复查用 guard_status）`)
  }
  lines.push('')
  lines.push('## L4 经验草稿（三类归宿）')
  lines.push(`- 待人工确认：${drafts.length} · 已启用：${actives.length} · 已忽略：${rejected.length}`)
  drafts.slice(-5).forEach((d) => lines.push(`- [draft/${d.destination || 'mistake'}] ${d.id} ${String(d.title).slice(0, 40)}（命中 ${d.hits} / 疑似误报 ${d.falsePositives}）`))
  actives.slice(-5).forEach((d) => lines.push(`- [active/${d.destination || 'mistake'}] ${d.id} ${String(d.title).slice(0, 40)}`))
  return {
    text: lines.join('\n'),
    events: events.length,
    blocks: blocks.length,
    warns: warns.length,
    warnsSuppressed: warnsSuppressed.length,
    shadowHits: shadowEvents.length,
    annotations: annotations.length,
    fails: fails.length,
    l4hits: l4hits.length,
    metrics,
    autonomy: {
      config: autonomyCfg,
      state: autonomyState,
      summary: recentChangeSummary(now),
      policy: Object.entries(autonomyState.policy || {}).map(([ruleId, e]) => ({ ruleId, ...e })),
      history: (autonomyState.history || []).slice(-8),
      notices: loadNotices().queue.slice(-8),
      recentHits: recentHitsForPanel(events, 8),
      complexity,
    },
    ruleHits: [...byRule.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([rule, count]) => ({ rule, count })),
    shadowRuleHits: [...shadowByRule.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([rule, count]) => ({ rule, count })),
    mistakes: { total: mks.total, confirmed: mks.confirmed, suspected: mks.suspected, corrected: mks.corrected, archived: mks.archived },
    top: top.map((r) => ({ ruleId: r.ruleId, type: r.type, W: r.W, count: r.count, evidence: String(r.evidence || '').slice(0, 60) })),
    drafts: drafts.slice(-5).map((d) => ({ id: d.id, title: d.title, destination: d.destination || 'mistake', hits: d.hits, falsePositives: d.falsePositives })),
    actives: actives.slice(-5).map((d) => ({ id: d.id, title: d.title, destination: d.destination || 'mistake' })),
    backlog: backlog.length,
  }
}

/** 生成 report.md（卡片页/设置区可读）。 */
export async function writeReport() {
  const r = await buildReport()
  try {
    await fs.mkdir(GUARD_DIR, { recursive: true })
    await fs.writeFile(REPORT_FILE, r.text + '\n', 'utf8')
  } catch { /* 写报告失败不阻塞 */ }
  return r
}
