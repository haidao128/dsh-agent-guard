// L4 学习进化层（方案第六节）：反思三问 → 规则草稿 → 账本回放 → 自动转正 → 护栏报告。
// 原则：全自动、不占老大时间；草稿先进 rules.l4.json，观察 3 天达标才转 active。
// 观测指标（方案第五节）：观察期 ≥3 天（老大 2026-12-09 定，7→3 天：3 天内重复犯也能快速转正）；命中 ≥2 次真实场景；误报率 <20%（命中后该调用顺利完成且无后续失败 = 疑似误报）。
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { GUARD_DIR, LEDGER_DIR } from './paths.js'
import { loadMistakes, mistakeStats, weightOf } from './mistakes.js'

export const RULES_L4_FILE = path.join(GUARD_DIR, 'rules.l4.json')
export const REPORT_FILE = path.join(GUARD_DIR, 'report.md')
const OBSERVE_DAYS = 3        // L4 草稿观察期（老大 2026-12-09 定：7→3 天）
const REPORT_DAYS = 7         // 账本统计/报告窗口（卡片「最近 7 天」）
const MAX_RULES = 200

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

export function extractDraftCandidate(improve) {
  const t = String(improve || '').trim()
  if (t.length < 12) return null
  if (!RULEABLE_RE.test(t)) return null
  return { title: t.replace(/\s+/g, ' ').slice(0, 100), evidence: t.slice(0, 300) }
}

export async function addDraft({ title, evidence = '', pattern = '' }) {
  const db = await loadL4()
  const dup = db.drafts.find((d) => d.title === title && d.state !== 'rejected')
  if (dup) return { draft: dup, duplicate: true }
  const now = new Date()
  const draft = {
    id: 'l4-' + now.getTime().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    title, evidence: String(evidence || ''), pattern: String(pattern || ''),
    action: 'warn', state: 'draft',
    createdAt: now.toISOString(), promotedAt: null,
    hits: 0, falsePositives: 0,
  }
  db.drafts.push(draft)
  await saveL4(db)
  return { draft, duplicate: false }
}

/** 已转正的 L4 规则（evaluate 用）。 */
export function activeRules(db) {
  return (db.drafts || []).filter((d) => d.state === 'active' && d.pattern)
}

/** 读最近 days 天全部会话账本（只读主文件，按 t 升序，sessionId 用文件名补）。 */
export async function readAllLedger(days = 7, now = Date.now()) {
  const cutoff = now - days * 86400000
  const out = []
  let files = []
  try { files = fsSync.readdirSync(LEDGER_DIR).filter((f) => f.endsWith('.events.jsonl')) } catch { return out }
  for (const f of files) {
    try {
      const raw = fsSync.readFileSync(path.join(LEDGER_DIR, f), 'utf8')
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try {
          const e = JSON.parse(line)
          if (e.t >= cutoff) {
            e.sessionId = f.replace('.events.jsonl', '')
            out.push(e)
          }
        } catch { /* 坏行跳过 */ }
      }
    } catch { /* 文件读失败跳过 */ }
  }
  return out.sort((a, b) => a.t - b.t)
}

/** 统计观察期草稿的命中与疑似误报（命中后 30 分钟内无 failed 结果 = 疑似误报）。 */
function statsFor(events) {
  const per = new Map()
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (e.kind !== 'l4-warn' || !Array.isArray(e.rules)) continue
    for (const ruleId of e.rules) {
      const p = per.get(ruleId) || { hits: 0, quiet: 0 }
      p.hits++
      const windowEnd = e.t + 30 * 60000
      const bad = events.some((x, j) => j > i && x.sessionId === e.sessionId && x.t > e.t && x.t <= windowEnd && x.kind === 'result' && x.failed)
      if (!bad) p.quiet++
      per.set(ruleId, p)
    }
  }
  return per
}

/** 自动转正：观察期 ≥3 天、命中 ≥2 次、误报率 <20% → active；否则继续观察（不降级）。 */
export async function autoPromote(now = Date.now()) {
  const db = await loadL4()
  const events = await readAllLedger(REPORT_DAYS, now)
  const obs = statsFor(events)
  let changed = false
  for (const d of db.drafts) {
    if (d.state !== 'draft') continue
    const ageDays = (now - Date.parse(d.createdAt)) / 86400000
    if (!(ageDays >= OBSERVE_DAYS)) continue
    const s = obs.get(d.id) || { hits: 0, quiet: 0 }
    d.hits = s.hits
    d.falsePositives = s.quiet
    if (s.hits >= 2 && s.quiet / s.hits < 0.2) {
      d.state = 'active'
      d.promotedAt = new Date(now).toISOString()
      changed = true
    }
  }
  if (changed) await saveL4(db)
  return db
}

/** 护栏报告（卡片页数据源）：规则统计 / 最近拦截告警 / 错题权重榜 / 本周复发趋势。 */
export async function buildReport(now = Date.now()) {
  const days = REPORT_DAYS
  const events = await readAllLedger(days, now)
  const blocks = events.filter((e) => e.kind === 'block')
  const warns = events.filter((e) => e.kind === 'warn')
  const l4hits = events.filter((e) => e.kind === 'l4-warn')
  const fails = events.filter((e) => e.kind === 'result' && e.failed)
  const byRule = new Map()
  for (const e of [...blocks, ...warns, ...l4hits]) {
    const rs = e.rules || (e.ruleId ? [e.ruleId] : [])
    for (const r of rs) byRule.set(r, (byRule.get(r) || 0) + 1)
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
  const lines = []
  lines.push(`# dsh-agent-guard 护栏报告（最近 ${REPORT_DAYS} 天）`)
  lines.push('')
  lines.push(`- 拦截：${blocks.length} · 告警：${warns.length} · 失败调用：${fails.length} · L4 命中：${l4hits.length}`)
  lines.push(`- 规则命中：${[...byRule.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([r, c]) => `${r}×${c}`).join(' · ') || '无'}`)
  lines.push(`- 每日告警/拦截趋势：${[...perDay.entries()].sort().map(([d, c]) => `${d.slice(5)}:${c}`).join(' ') || '无'}`)
  lines.push(`- 错题：${mks.total} 条（未整改 ${mks.confirmed} · 待确认 ${mks.suspected} · 已改正 ${mks.corrected} · 已归档 ${mks.archived}）`)
  if (top.length) {
    lines.push('')
    lines.push('## 错题权重榜（Top 5，仅未整改）')
    top.forEach((r, i) => lines.push(`${i + 1}. [${r.ruleId}] ${r.type} · W=${Math.round(r.W * 10) / 10} ×${r.count}${r.evidence ? ' · ' + String(r.evidence).slice(0, 50) : ''}`))
  }
  if (mks.corrected || mks.archived) {
    lines.push(`- 不占榜：已改正 ${mks.corrected} 条 · 已归档 ${mks.archived} 条（复查用 guard_status）`)
  }
  lines.push('')
  lines.push('## L4 规则')
  lines.push(`- 观察中：${drafts.length} · 已转正：${actives.length}`)
  drafts.slice(-5).forEach((d) => lines.push(`- [draft] ${d.id} ${String(d.title).slice(0, 40)}（命中 ${d.hits} / 疑似误报 ${d.falsePositives}）`))
  actives.slice(-5).forEach((d) => lines.push(`- [active] ${d.id} ${String(d.title).slice(0, 40)}`))
  return {
    text: lines.join('\n'),
    events: events.length,
    blocks: blocks.length,
    warns: warns.length,
    fails: fails.length,
    l4hits: l4hits.length,
    ruleHits: [...byRule.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([rule, count]) => ({ rule, count })),
    mistakes: { total: mks.total, confirmed: mks.confirmed, suspected: mks.suspected, corrected: mks.corrected, archived: mks.archived },
    top: top.map((r) => ({ ruleId: r.ruleId, type: r.type, W: r.W, count: r.count, evidence: String(r.evidence || '').slice(0, 60) })),
    drafts: drafts.slice(-5).map((d) => ({ id: d.id, title: d.title, hits: d.hits, falsePositives: d.falsePositives })),
    actives: actives.slice(-5).map((d) => ({ id: d.id, title: d.title })),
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
