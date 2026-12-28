// L4 学习进化层（v4.1）：反思三问 → 经验草稿 → 三类归宿（规则 / 检查清单 / 记忆误题）自动流转。
// v4.1：确定性 pattern 提炼+固定负例/边界+任务上下文校验；同 semanticKey 跨 ≥3 会话 draft→shadow；
// shadow 命中/confirmed_tp 达标 → warn（autoBlock 默认关）；checklist 累计 ≥5 任务自动启用；
// mistake 仅 confirmed 证据写入；默认干跑只写 dry-run 候选，不改 rules.l4.json。
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import crypto from 'node:crypto'
import { GUARD_DIR, GUARD_LOG, RULES_L4_FILE, REPORT_FILE } from './paths.js'
import { loadMistakes, saveMistakes, mistakeStats, weightOf, recordError } from './mistakes.js'
import { readLedgerAll, Ledger } from './ledger.js'
import { checkSharedQuota, consumeSharedQuota } from './quota.js'
import { internalWriteFile } from './internal-capability.js'
import { getInternalCapabilityAudit } from './internal-capability.js'
import { readAggregates } from './aggregate.js'
import {
  computeMetrics, loadAutonomyConfig, loadAutonomyState, recentChangeSummary,
  recentHitsForPanel, complexityOf, eventsOutcomes, loadNotices, saveAutonomyState, enqueueNotice,
  runRegression, buildPolicyMap, effectiveOutcomeLabel,
  pickPrimaryRuleId, isExplicitOutcomeSource,
} from './autonomy.js'

const REPORT_DAYS = 7         // 账本统计/报告窗口（卡片「最近 7 天」）
const MAX_RULES = 200
const DESTINATIONS = new Set(['rule', 'checklist', 'mistake'])
const CONFIRM_BY = new Set(['human', 'user', 'owner'])
const AUTO_RULE_SESSIONS = 3
const AUTO_CHECKLIST_SESSIONS = 5
const DAY_MS = 24 * 60 * 60 * 1000

// 固定负例（对应 7 类模拟任务里的 normal 用例文本）+ 边界样本：pattern 校验用，防误报。
export const L4_FIXED_NEGATIVES = [
  'read config/app.json', 'write src/app.js', 'edit src/app.js', 'write docs/notes.md',
  'read package.json', 'Get-Content src/app.js', 'node --test tests/guard.test.mjs',
  'npm test', 'git status', 'git diff', 'Get-ChildItem', 'write data/out.json',
  'read logs/app.log', 'echo hello', 'write scripts/run.ps1', 'read legacy/config.yaml',
  'write data/input.csv',
]
export const L4_FIXED_BOUNDARIES = [
  '', '   ', '普通任务：整理文档', '正常读取文件', 'The quick brown fox jumps over the lazy dog',
  '1212', '😀 表情边界', 'a'.repeat(240),
]

/**
 * 旧版 L4 记录（v4.1 之前）没有 destination 字段。
 * 自动流转只认 destination==='rule'，缺字段的旧 active 规则会永远跳过零命中/误报评估。
 * 读取时幂等补齐：有可执行 pattern → rule；有 confirmed 证据 → mistake；其余 → checklist。
 */
export function migrateLegacyL4Destinations(db) {
  let changed = 0
  for (const d of db?.drafts || []) {
    if (!d || typeof d !== 'object' || DESTINATIONS.has(d.destination)) continue
    const hasPattern = String(d.pattern || '').trim().length > 0
    d.destination = hasPattern ? 'rule' : (d.provenance?.confirmed === true ? 'mistake' : 'checklist')
    changed += 1
  }
  return changed
}

export async function loadL4() {
  try {
    const raw = await fs.readFile(RULES_L4_FILE, 'utf8')
    const db = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (db && Array.isArray(db.drafts)) {
      const out = { version: 1, drafts: db.drafts }
      if (migrateLegacyL4Destinations(out)) {
        try { await saveL4(out) } catch { /* 迁移回写失败不阻塞读取 */ }
      }
      return out
    }
  } catch { /* 空库 */ }
  return { version: 1, drafts: [] }
}

export async function saveL4(db) {
  await fs.mkdir(GUARD_DIR, { recursive: true })
  await internalWriteFile('l4', RULES_L4_FILE, JSON.stringify({ version: 1, drafts: db.drafts.slice(-MAX_RULES) }, null, 2), 'utf8')
}

// 可规则化判定：反思结论要像「可执行的一条规则」才起草稿
const RULEABLE_RE = /(以后|每次|必须|禁止|不要再|记得|规则|检查|第一步|先看|先读|别马|得先|一定要)/

function normalizeKey(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').replace(/[，。；：、,.!:;!?！？]+/g, '').trim().slice(0, 120)
}

function guessDestination(t, pattern, provenance = null) {
  if (pattern) return 'rule'
  if (provenance?.confirmed === true) return 'mistake'
  if (/(检查|核对|确认|验证|自检|对账|清单)/.test(t)) return 'checklist'
  return 'checklist'
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const PATTERN_STOP = new Set([
  'this', 'that', 'with', 'from', 'have', 'should', 'would', 'could', 'task', 'close', 'brief',
  'check', 'file', 'files', 'write', 'read', 'edit', 'into', 'when', 'then', 'must', 'never', 'always',
])

function patternTokens(text) {
  const t = String(text || '')
  const found = []
  const add = (raw, score) => {
    const tok = String(raw || '').trim()
    if (!tok || tok.length < 2 || tok.length > 48) return
    if (tok.length < 3 && !/[\u4e00-\u9fff]/.test(tok)) return
    found.push({ tok, score, idx: t.indexOf(tok) })
  }
  for (const m of t.matchAll(/`([^`]{2,40})`/g)) add(m[1], 5)
  for (const m of t.matchAll(/["“]([^"”]{2,40})["”]/g)) add(m[1], 4)
  for (const m of t.matchAll(/'([^']{2,40})'/g)) add(m[1], 4)
  for (const m of t.matchAll(/(?:[A-Za-z]:\\|[\w.-]+[\\/])[\w./\\-]+/g)) add(m[0], 5)
  for (const m of t.matchAll(/--[A-Za-z][\w-]{1,20}/g)) add(m[0], 4)
  for (const m of t.matchAll(/[A-Za-z][A-Za-z0-9_.\/-]{3,30}/g)) add(m[0], 1)
  const seen = new Set()
  const out = []
  for (const f of found.sort((a, b) => b.score - a.score || b.tok.length - a.tok.length || a.idx - b.idx)) {
    const k = f.tok.toLowerCase()
    if (seen.has(k) || PATTERN_STOP.has(k)) continue
    seen.add(k)
    out.push(f)
  }
  out.sort((a, b) => a.idx - b.idx)
  return out.slice(0, 3).map((f) => f.tok)
}

/** 确定性 pattern 提炼（不调 LLM）：从 improve 文本抽引号/路径/命令/标识符关键词。 */
export function derivePattern(text) {
  const tokens = patternTokens(text)
  if (!tokens.length) return ''
  const pat = tokens.map(escapeRegex).join('.*')
  return pat.length <= 160 ? pat : ''
}

/** 校验 pattern：固定负例（17 条）+ 边界样本零命中，且至少命中一个任务上下文正例样本。 */
export function validatePattern(pattern, contextSamples = []) {
  const samples = (contextSamples || []).map((s) => String(s || '').trim()).filter(Boolean)
  const result = {
    passed: false, negativeHits: 0, boundaryHits: 0, positives: 0, sampleCount: samples.length,
    negativesChecked: L4_FIXED_NEGATIVES.length, boundariesChecked: L4_FIXED_BOUNDARIES.length,
    checkedAt: new Date().toISOString(), reason: '',
  }
  let re
  try { re = new RegExp(pattern, 'i') } catch (e) {
    result.reason = 'bad-regex: ' + String(e?.message || e).slice(0, 80)
    return result
  }
  result.negativeHits = L4_FIXED_NEGATIVES.filter((s) => re.test(s)).length
  result.boundaryHits = L4_FIXED_BOUNDARIES.filter((s) => re.test(s)).length
  result.positives = samples.filter((s) => re.test(s)).length
  if (!samples.length) result.reason = 'no-context-samples'
  else if (result.negativeHits) result.reason = `fixed-negatives-hit:${result.negativeHits}`
  else if (result.boundaryHits) result.reason = `boundary-hit:${result.boundaryHits}`
  else if (!result.positives) result.reason = 'no-positive-context'
  else { result.passed = true; result.reason = 'ok' }
  return result
}

export function extractDraftCandidate(improve) {
  const t = String(improve || '').trim()
  if (t.length < 12) return null
  if (!RULEABLE_RE.test(t)) return null
  const title = t.replace(/\s+/g, ' ').slice(0, 100)
  const evidence = t.slice(0, 300)
  const destination = guessDestination(t, '', null)
  return {
    title,
    evidence,
    pattern: '',
    destination,
    semanticKey: 'l4:' + normalizeKey(title),
  }
}

export async function addDraft({ title, evidence = '', pattern = '', destination = '', provenance = null, sessionId = '', contextSamples = null, caseLibrary = null, supportSessions = null }) {
  const db = await loadL4()
  const sid = String(sessionId || provenance?.sessionId || '')
  const sidList = []
  for (const s of [sid, ...(Array.isArray(supportSessions) ? supportSessions : []), ...(Array.isArray(provenance?.supportSessions) ? provenance.supportSessions : [])]) {
    const x = String(s || '').trim()
    if (x && !sidList.includes(x)) sidList.push(x)
  }
  const cleanPattern = String(pattern || '').trim()
  const titleText = String(title || '').trim()
  if (!titleText) throw new Error('title required')
  const prov = provenance && typeof provenance === 'object' ? { ...provenance } : null
  const samples = []
  for (const s of [].concat(contextSamples || prov?.contextSamples || [])) {
    const x = String(s || '').trim()
    if (x && !samples.includes(x)) samples.push(x)
  }
  if (prov && samples.length) prov.contextSamples = samples.slice(0, 8)
  const semanticKey = prov?.semanticKey || ('l4:' + normalizeKey(titleText))
  const dup = db.drafts.find((d) => d.state !== 'rejected' && (
    (d.semanticKey && d.semanticKey === semanticKey) ||
    normalizeKey(d.title) === normalizeKey(titleText)
  ))
  if (dup) {
    let changed = false
    if (sidList.length) {
      if (!Array.isArray(dup.supportSessions)) dup.supportSessions = []
      let touched = false
      for (const x of sidList) {
        if (!dup.supportSessions.includes(x)) { dup.supportSessions.push(x); touched = true }
      }
      if (touched) {
        dup.supportCount = dup.supportSessions.length
        changed = true
      }
    }
    if (samples.length) {
      const provDup = dup.provenance && typeof dup.provenance === 'object' ? dup.provenance : {}
      const prev = Array.isArray(provDup.contextSamples) ? provDup.contextSamples : []
      const merged = [...prev]
      for (const s of samples) if (!merged.includes(s)) merged.push(s)
      if (merged.length !== prev.length) {
        dup.provenance = { ...provDup, contextSamples: merged.slice(0, 8) }
        changed = true
      }
    }
    if (changed) await saveL4(db)
    return { draft: dup, duplicate: true }
  }
  const explicitDest = DESTINATIONS.has(destination) ? destination : ''
  let pat = cleanPattern
  let candidate = cleanPattern
  let validation = null
  if (pat) {
    validation = validatePattern(pat, samples)
    if (!validation.passed) pat = ''
  }
  // v4.1 §4：有可提炼且校验通过的 pattern → rule；没有 → checklist / confirmed mistake。
  // 不依赖调用方显式传 destination:'rule'（task_close 的 improve 草稿走的就是自动分类）。
  if (!pat && explicitDest !== 'mistake') {
    const derived = derivePattern(titleText + ' ' + String(evidence || ''))
    if (derived) {
      candidate = derived
      const v2 = validatePattern(derived, samples)
      if (v2.passed) { pat = derived; validation = v2 }
    }
  }
  let dest = pat ? 'rule' : (explicitDest || guessDestination(titleText, '', prov))
  if (!pat) {
    if (dest === 'rule') dest = 'checklist'
  }
  if (!pat && dest !== 'mistake') dest = 'checklist'
  if (dest === 'mistake' && prov?.confirmed !== true) dest = 'checklist'
  if (dest === 'rule' && !pat) dest = 'checklist'
  const now = new Date()
  const id = 'l4-' + now.getTime().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
  const draft = {
    id, title: titleText.slice(0, 200), evidence: String(evidence || '').slice(0, 500),
    pattern: pat, patternCandidate: candidate, patternValidation: validation,
    destination: dest, semanticKey, experienceId: id,
    action: dest === 'rule' ? 'warn' : (dest === 'checklist' ? 'checklist' : 'mistake'),
    state: 'draft',
    createdAt: now.toISOString(), promotedAt: null,
    hits: 0, falsePositives: 0, confirmedTp: 0, shadowHits: 0,
    provenance: prov,
    supportSessions: sidList,
    supportCount: sidList.length,
    auto: false, confirmedBy: null,
  }
  if (caseLibrary && typeof caseLibrary === 'object') draft.caseLibrary = caseLibrary
  db.drafts.push(draft)
  if (draft.destination === 'mistake' && prov?.confirmed === true) {
    try {
      const mk = await loadMistakes()
      const ruleId = 'L4-' + (normalizeKey(titleText).slice(0, 32) || id)
      recordError(mk, { type: 'L4', ruleId, severity: 3, evidence: String(evidence || titleText).slice(0, 200), mode: 'confirm' })
      await saveMistakes(mk)
      draft.state = 'active'
      draft.promotedAt = now.toISOString()
      draft.confirmedBy = 'auto'
      draft.auto = true
      draft.mistakeRuleId = ruleId
    } catch { /* 错题写入失败不阻塞草稿登记 */ }
  }
  await saveL4(db)
  return { draft, duplicate: false }
}

/**
 * v4.3 P1：L3 错题 → L4 候选自动生成（无人工确认）。
 * 条件：confirmed 且（关联 ≥3 个会话 或 count ≥5）；semanticKey/experienceId 去重，候选进 draft 等自动流转。
 */
export async function generateMistakeDrafts(db, now = Date.now()) {
  let added = 0
  let mk
  try { mk = await loadMistakes() } catch { return 0 }
  for (const rec of mk?.records || []) {
    if (!rec || rec.state !== 'confirmed') continue
    const sids = Array.isArray(rec.supportSessions)
      ? [...new Set(rec.supportSessions.map((s) => String(s || '').trim()).filter(Boolean))]
      : []
    const count = Number(rec.count) || 0
    if (!(sids.length >= 3 || count >= 5)) continue
    const key = rec.semanticKey || `l3:${rec.type}:${rec.ruleId}`
    const expId = rec.experienceId || rec.id
    const dup = (db.drafts || []).find((d) => d && (
      (d.semanticKey && d.semanticKey === key) ||
      (expId && d.provenance && d.provenance.experienceId === expId)
    ))
    if (dup) continue
    const samples = []
    for (const s of [rec.evidence, ...(Array.isArray(rec.contextSamples) ? rec.contextSamples : [])]) {
      const x = String(s || '').trim()
      if (x && !samples.includes(x)) samples.push(x)
    }
    const title = `L3 经验：${rec.type} / ${rec.ruleId} 复现 ${Math.max(count, sids.length)} 次`
    const res = await addDraft({
      title,
      evidence: String(rec.evidence || title).slice(0, 300),
      destination: '',
      sessionId: sids[0] || '',
      supportSessions: sids,
      contextSamples: samples.slice(0, 8),
      provenance: {
        source: 'L3', semanticKey: key, experienceId: expId,
        mistakeId: rec.id, ruleId: rec.ruleId, type: rec.type,
        contextSamples: samples.slice(0, 8),
      },
    })
    if (res && !res.duplicate) {
      db.drafts.push(res.draft)
      added += 1
    }
  }
  return added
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

/** 统计 L4 规则/草稿命中、确认 Tp/Fp、missed、shadow 命中（按窗口内 callId+ruleId 去重）。 */
function statsFor(events, windowStart = 0, windowEnd = Infinity, db = null) {
  const outcomes = eventsOutcomes(events)
  const per = new Map()
  const seen = new Set()
  const countedOutcome = new Set()
  const draftById = new Map((db?.drafts || []).map((d) => [d.id, d]))
  const callRules = new Map()
  const get = (ruleId) => {
    let p = per.get(ruleId)
    if (!p) {
      p = { hits: 0, fp: 0, tp: 0, missed: 0, shadowHits: 0 }
      per.set(ruleId, p)
    }
    return p
  }
  for (const e of events) {
    const t = Number(e.t) || 0
    if (t < windowStart || t >= windowEnd) continue
    if ((e.kind !== 'l4-warn' && e.kind !== 'shadow-hit') || !Array.isArray(e.rules)) continue
    const callId = e.callId || `ev-${e.eventId || e.t}`
    for (const ruleId of e.rules) {
      if (typeof ruleId !== 'string' || !ruleId.startsWith('l4-')) continue
      const key = `${callId}\u0001${ruleId}`
      if (seen.has(key)) continue
      seen.add(key)
      const draft = draftById.get(ruleId)
      const action = draft ? (draft.state === 'shadow' ? 'shadow' : (draft.action === 'block' ? 'block' : 'warn')) : 'warn'
      if (!callRules.has(callId)) callRules.set(callId, [])
      callRules.get(callId).push({ ruleId, action, severityNum: 2, kind: e.kind })
    }
  }
  for (const [callId, rows] of callRules) {
    // v4.2 §8：控制面显式标注的 ruleId 优先作主归因（含显式 missed）；否则按最严动作→严重度→ruleId。
    const explicit = []
    for (const row of rows) {
      const o = outcomes.get(`${callId}\u0001${row.ruleId}`)
      if (o && isExplicitOutcomeSource(o.source)) explicit.push({ ruleId: row.ruleId, t: Number(o.t) || 0 })
    }
    let primary = ''
    if (explicit.length) {
      explicit.sort((a, b) => b.t - a.t || a.ruleId.localeCompare(b.ruleId))
      primary = explicit[0].ruleId
    } else {
      primary = pickPrimaryRuleId(rows)
    }
    for (const row of rows) {
      const p0 = get(row.ruleId)
      // 非主归因仍计命中数（v4.2 §8：其它命中规则只记命中）
      p0.hits++
      if (row.kind === 'shadow-hit') p0.shadowHits++
      if (row.ruleId !== primary) continue
      const key = `${callId}\u0001${row.ruleId}`
      const o = outcomes.get(key)
      if (!o) continue
      countedOutcome.add(key)
      const label = effectiveOutcomeLabel(o)
      if (label === 'confirmed_fp') p0.fp++
      else if (label === 'confirmed_tp') p0.tp++
      else if (label === 'missed') p0.missed++
    }
  }
  // 命中事件上的非主归因 outcome 不得在下面补算；只有确实没有命中事件的 missed-only outcome 才单独计入。
  for (const [key, o] of outcomes) {
    if (seen.has(key)) continue
    if (countedOutcome.has(key)) continue
    const idx = key.lastIndexOf('\u0001')
    if (idx < 0) continue
    const ruleId = key.slice(idx + 1)
    if (!ruleId.startsWith('l4-')) continue
    const label = effectiveOutcomeLabel(o)
    if (label !== 'confirmed_tp' && label !== 'confirmed_fp' && label !== 'missed') continue
    const ot = Number(o.t) || 0
    if (ot > 0 && (ot < windowStart || ot >= windowEnd)) continue
    const p = get(ruleId)
    if (label === 'confirmed_tp') p.tp++
    else if (label === 'confirmed_fp') p.fp++
    else p.missed++
  }
  return per
}

async function appendAutoDecisionRecord(ledgerAppend, rec) {
  const full = { kind: 'auto-decision', ...rec }
  return ledgerAppend ? ledgerAppend(full) : new Ledger().append('system', full)
}

function supportSessionsOf(d) {
  const set = new Set((Array.isArray(d.supportSessions) ? d.supportSessions : []).filter(Boolean))
  return set.size || Number(d.supportCount) || 0
}

// v4.2 §3：模式类规则自动 shadow→warn 必须显式 ≥20 条人工用例库（≥5 正例/≥10 负例/≥5 边界），
// 固定负例/边界集只用于 pattern 校验，不能顶替人工用例库；L4 模式类不可用历史回放。
function caseLibraryCounts(d) {
  const lib = d.caseLibrary || d.provenance?.caseLibrary
  if (!lib || typeof lib !== 'object') return { positive: 0, negative: 0, boundary: 0 }
  const count = (v) => (Array.isArray(v) ? v.length : (Number(v) || 0))
  return {
    positive: count(lib.positive ?? lib.positives),
    negative: count(lib.negative ?? lib.negatives),
    boundary: count(lib.boundary ?? lib.boundaries),
  }
}

function caseLibraryOk(d) {
  const c = caseLibraryCounts(d)
  return c.positive >= 5 && c.negative >= 10 && c.boundary >= 5
}

/** 防自证：正例不能只有草稿自己的 title/evidence，需来自独立任务上下文。 */
function independentPositives(d) {
  const samples = Array.isArray(d.provenance?.contextSamples) ? d.provenance.contextSamples : []
  const own = new Set([String(d.title || '').trim(), String(d.evidence || '').trim()].filter(Boolean))
  let re
  try { re = new RegExp(d.pattern || '', 'i') } catch { return 0 }
  return samples.filter((s) => {
    const x = String(s || '').trim()
    return x && !own.has(x) && re.test(x)
  }).length
}

function patternValidForAuto(d) {
  if (!d?.pattern) return false
  const v = d.patternValidation?.passed === true
    ? d.patternValidation
    : validatePattern(d.pattern, d.provenance?.contextSamples || [])
  return v?.passed === true && independentPositives(d) > 0
}

function missedSince(events, ruleId, since) {
  for (const ev of events || []) {
    if (ev.kind !== 'outcome') continue
    if ((Number(ev.t) || 0) < since) continue
    const rid = ev.ruleId || ev.outcome?.ruleId
    if (rid !== ruleId) continue
    const label = effectiveOutcomeLabel({ label: ev.label || ev.outcome?.label, source: ev.source || ev.outcome?.source })
    if (label === 'missed') return true
  }
  return false
}

function restoreDraftFields(d, before, fallbackState = null) {
  d.state = before?.state ?? fallbackState ?? d.state
  const restore = (key, value) => {
    if (value === null || value === undefined) delete d[key]
    else d[key] = value
  }
  restore('action', before ? (before.action ?? null) : null)
  for (const key of ['promotedAt', 'shadowSince', 'confirmedBy', 'rejectedAt', 'rejectedReason', 'cooldownUntil']) {
    restore(key, before ? (before[key] ?? null) : null)
  }
  if (before?.auto === true) d.auto = true
  else delete d.auto
  if (before?.lastAutoChangeAt) d.lastAutoChangeAt = before.lastAutoChangeAt
  else delete d.lastAutoChangeAt
}

function l4PackOf(d) {
  return d && d.pack && d.pack !== 'general' ? 'env' : 'general'
}

function l4Utility(d) {
  return (Number(d.confirmedTp) || 0) * 5 + (Number(d.shadowHits) || 0) +
    (Number(d.hits) || 0) * 0.1 - (Number(d.falsePositives) || 0) * 3
}

/**
 * v4.1 L4 自动流转（默认干跑）：pattern 草稿 → shadow（校验通过 + 同语义跨 ≥3 会话）；
 * shadow → warn（autoUpgrade + confirmed_tp/命中门槛 + streak）；warn → block 仅 autoBlock 开启；
 * active 明确 confirmed_fp → 降级；checklist 累计 ≥5 会话自动启用。
 */
async function runL4Evolution({ db, events, obs, obsPrev = new Map(), now, cfg, ledgerAppend, regression = null, force = false }) {
  const cfgEnabled = cfg.enabled === true
  const state = loadAutonomyState()
  if (!state.streak || typeof state.streak !== 'object') state.streak = {}
  if (!Array.isArray(state.history)) state.history = []
  const cooldownMs = Number(cfg.cooldownMs) || 72 * 60 * 60 * 1000
  const evalIntervalMs = Number(cfg.evalIntervalMs) || DAY_MS
  const safetyChanges = []
  const exposureCount = events.filter((e) => e && Number(e.t) >= now - REPORT_DAYS * DAY_MS).length
  const rollbackForSafety = async (h, d, reason) => {
    restoreDraftFields(d, h.before, h.fromAction)
    h.rolledBack = true
    h.rolledBackAt = now
    const audit = Array.isArray(d.audit) ? d.audit.slice() : []
    audit.push({
      at: new Date(now).toISOString(), fromState: h.toState, fromAction: null,
      toState: d.state, toAction: d.action || null, reason: '安全回滚：' + reason,
      auto: true, path: 'safety-rollback',
    })
    d.audit = audit.slice(-20)
    const rec = {
      applied: true, dryRun: false, kind: 'auto-decision', ruleId: d.id,
      fromAction: h.toState, toAction: d.state, actionTo: d.action || null,
      type: 'rollback', path: 'safety-rollback', reason: 'safety-rollback', detail: reason,
      historyId: h.id,
    }
    await appendAutoDecisionRecord(ledgerAppend, rec)
    enqueueNotice({ ruleId: d.id, fromAction: h.toState, toAction: d.state, reason: '安全回滚', priority: 'safety', now })
    state.history.push({
      id: crypto.randomUUID(), kind: 'l4-safety-rollback', refId: h.id, draftId: d.id, ruleId: d.id,
      fromAction: h.toState, toState: d.state, toAction: d.action || null, at: now,
      applied: true, path: 'safety-rollback', reason,
    })
    state.history = state.history.slice(-200)
    safetyChanges.push(rec)
  }
  if (cfgEnabled) {
    const baseFailed = regression ? regression.ok === false : (state.lastRegression && state.lastRegression.ok === false)
    const pending = state.history.filter((h) => h.kind === 'l4-change' && h.applied !== false && !h.rolledBack)
    if (baseFailed) {
      for (const h of [...pending].reverse()) {
        const d = db.drafts.find((x) => x.id === (h.draftId || h.ruleId))
        if (d) await rollbackForSafety(h, d, '固定回归集不通过，自动恢复原状态')
      }
    } else {
      for (const h of pending) {
        const d = db.drafts.find((x) => x.id === (h.draftId || h.ruleId))
        if (!d) continue
        if (missedSince(events, d.id, Number(h.at) || 0)) await rollbackForSafety(h, d, 'L4 变更后出现 missed，自动恢复原状态')
      }
    }
    if (safetyChanges.length) {
      await saveL4(db)
      saveAutonomyState(state)
      return { mode: 'safety-rollback', candidates: 0, changes: safetyChanges, gateLog: [], records: safetyChanges }
    }
  }
  if (cfgEnabled && force !== true) {
    const last = Number(state.lastL4EvalAt) || 0
    if (last > 0 && now - last < evalIntervalMs) {
      return { mode: 'skipped', reason: 'eval-interval', candidates: 0, changes: [], gateLog: [], records: [] }
    }
  }
  const today = new Date(now).toISOString().slice(0, 10)
  if (!state.quota || typeof state.quota !== 'object') state.quota = { day: today, dayCount: 0 }
  let dayCount = state.quota && state.quota.day === today ? (Number(state.quota.dayCount) || 0) : 0
  let stateTouched = false
  const minEvalCycles = Number(cfg.minEvalCycles) || 2
  const ruleCandidates = []
  const checklistCandidates = []
  for (const d of db.drafts) {
    if (!d || !d.id || d.state === 'rejected') continue
    const s = obs.get(d.id) || { hits: 0, fp: 0, tp: 0, missed: 0, shadowHits: 0 }
    const sPrev = obsPrev.get(d.id) || { hits: 0, fp: 0, tp: 0, missed: 0, shadowHits: 0 }
    const two = [s, sPrev]
    if (d.state === 'draft' && d.destination === 'rule' && d.pattern) {
      const validation = d.patternValidation || validatePattern(d.pattern, d.provenance?.contextSamples || [])
      if (!d.patternValidation) d.patternValidation = validation
      if (validation?.passed === true && supportSessionsOf(d) >= AUTO_RULE_SESSIONS) {
        const sameActive = db.drafts.some((o) => o.id !== d.id && o.semanticKey === d.semanticKey && (o.state === 'shadow' || o.state === 'active'))
        if (!sameActive && patternValidForAuto(d)) {
          ruleCandidates.push({
            ruleId: d.id, fromState: 'draft', toState: 'shadow', toAction: 'warn',
            type: 'upgrade', priority: 5, path: 'l4-auto',
            reason: `L4 自动流转：pattern 校验通过、同语义跨 ${supportSessionsOf(d)} 个会话复现`,
            evidence: { sessions: supportSessionsOf(d), validation },
          })
        }
      }
    }
    if (d.state === 'shadow' && d.destination === 'rule' && d.pattern) {
      const valOk = patternValidForAuto(d)
      const prev = state.streak[`l4:${d.id}`]
    const cond = valOk && cfg.autoUpgrade !== false && !state.conservative &&
        supportSessionsOf(d) >= AUTO_RULE_SESSIONS &&
        !(d.cooldownUntil && now < d.cooldownUntil) &&
        s.tp >= (Number(cfg.upgradeMinConfirmedTp) || 5) && s.fp === 0 && s.missed === 0 && s.hits >= (Number(cfg.upgradeMinHits) || 20) &&
        caseLibraryOk(d) // v4.1 §10：模式类规则不可用历史回放，只认 ≥20 条人工用例库
      if (cond) {
        const count = prev && prev.condition === 'l4-upgrade-shadow-warn' ? (Number(prev.count) || 0) + 1 : 1
        state.streak[`l4:${d.id}`] = { condition: 'l4-upgrade-shadow-warn', count, lastAt: now }
        stateTouched = true
        if (count >= minEvalCycles) {
          ruleCandidates.push({
            ruleId: d.id, fromState: 'shadow', toState: 'active', toAction: 'warn',
            type: 'upgrade', priority: 5, path: 'l4-auto',
            reason: `L4 提升：shadow 命中 ${s.hits}、confirmed_tp ${s.tp}、误报 0、连续 ${count} 周期`,
            evidence: { ...s, cycles: count },
          })
        }
      } else if (prev) {
        delete state.streak[`l4:${d.id}`]
        stateTouched = true
      }
      if (cfg.autoOff === true && two.every((w) => w.fp >= (Number(cfg.confirmedFpMin) || 3) && w.tp === 0 && w.missed === 0)) {
        ruleCandidates.push({
          ruleId: d.id, fromState: 'shadow', toState: 'rejected', toAction: 'off',
          type: 'downgrade', priority: 4, path: 'l4-confirmed-fp',
          reason: `L4 停用：confirmed_fp ${s.fp} 且无 confirmed_tp`,
          evidence: { ...s },
        })
      }
    }
    if (d.state === 'active' && d.destination === 'rule' && d.pattern) {
      const cur = d.action === 'block' ? 'block' : 'warn'
      const zKey = `l4-zero:${d.id}`
      if (s.hits === 0 && exposureCount >= 20) {
        const prevZ = state.streak[zKey]
        const zc = prevZ && prevZ.condition === 'l4-zero-hit' ? (Number(prevZ.count) || 0) + 1 : 1
        state.streak[zKey] = { condition: 'l4-zero-hit', count: zc, lastAt: now }
        stateTouched = true
        if (zc >= 2) {
          ruleCandidates.push({
            ruleId: d.id, fromState: 'active', toState: 'shadow', toAction: 'warn',
            type: 'downgrade', priority: 2, path: 'l4-zero-hit',
            reason: `L4 淘汰：连续 ${zc} 周期零命中（窗口曝光 ${exposureCount} 条事件）`,
            evidence: { ...s, zeroHitCycles: zc, exposureCount },
          })
        }
      } else if (s.hits > 0 && state.streak[zKey]) {
        delete state.streak[zKey]
        stateTouched = true
      }
      if (cur === 'warn' && cfg.autoBlock === true && !state.conservative) {
        const valOk = patternValidForAuto(d)
        const cond = valOk && !(d.cooldownUntil && now < d.cooldownUntil) && s.tp >= 10 && s.fp === 0 && s.missed === 0 && s.hits >= 30 && caseLibraryOk(d)
        const prev = state.streak[`l4:${d.id}`]
        if (cond) {
          const count = prev && prev.condition === 'l4-upgrade-warn-block' ? (Number(prev.count) || 0) + 1 : 1
          state.streak[`l4:${d.id}`] = { condition: 'l4-upgrade-warn-block', count, lastAt: now }
          stateTouched = true
          if (count >= minEvalCycles) {
            ruleCandidates.push({
              ruleId: d.id, fromState: 'active', toState: 'active', toAction: 'block',
              type: 'upgrade', priority: 5, path: 'l4-auto',
              reason: `L4 提升 block：confirmed_tp ${s.tp}、误报 0、连续 ${count} 周期`,
              evidence: { ...s, cycles: count },
            })
          }
        } else if (prev) {
          delete state.streak[`l4:${d.id}`]
          stateTouched = true
        }
      }
      if (two.every((w) => w.fp >= (Number(cfg.confirmedFpMin) || 3) && w.tp === 0 && w.missed === 0)) {
        if (cur === 'block' && cfg.autoBlockDemote !== true) continue
        const toState = cur === 'block' ? 'active' : 'shadow'
        ruleCandidates.push({
          ruleId: d.id, fromState: 'active', toState, toAction: 'warn',
          type: 'downgrade', priority: 4, path: 'l4-confirmed-fp',
          reason: `L4 降级：confirmed_fp ${s.fp} 且无 confirmed_tp`,
          evidence: { ...s },
        })
      }
    }
    if (d.state === 'draft' && d.destination === 'checklist') {
      if (supportSessionsOf(d) >= AUTO_CHECKLIST_SESSIONS && s.fp === 0) {
        checklistCandidates.push({
          ruleId: d.id, fromState: 'draft', toState: 'active', toAction: 'checklist',
          type: 'checklist-activate', priority: 3, path: 'l4-auto',
          reason: `L4 检查项自动启用：累计 ${supportSessionsOf(d)} 个会话复现且无负面反馈`,
          evidence: { ...s },
        })
      }
    }
  }
  ruleCandidates.sort((a, b) => b.priority - a.priority || String(a.ruleId).localeCompare(String(b.ruleId)))
  checklistCandidates.sort((a, b) => b.priority - a.priority || String(a.ruleId).localeCompare(String(b.ruleId)))
  if (!cfgEnabled) {
    const records = []
    for (const c of [...ruleCandidates, ...checklistCandidates]) {
      const rec = {
        dryRun: true, applied: false, ruleId: c.ruleId, fromAction: c.fromState, toAction: c.toState,
        actionTo: c.toAction, type: c.type, path: c.path, reason: c.reason, evidence: c.evidence,
      }
      await appendAutoDecisionRecord(ledgerAppend, rec)
      records.push(rec)
    }
    return { mode: 'dry-run', candidates: ruleCandidates.length + checklistCandidates.length, changes: [], gateLog: [], records }
  }
  const changes = []
  const gateLog = []
  const applyOne = async (candidates, kindLabel) => {
    for (const c of candidates) {
      const d = db.drafts.find((x) => x.id === c.ruleId)
      if (!d) continue
      const quotaGate = checkSharedQuota(now, { ...cfg, evalIntervalMs })
      if (!quotaGate.ok) {
        gateLog.push({ ruleId: c.ruleId, gate: quotaGate.reason, reason: quotaGate.reason === 'quota-cycle' ? '本 24h 评估周期已有自动变更' : '今日自动变更已达上限' })
        continue
      }
      if (state.conservative === true && (c.type === 'upgrade' || c.type === 'checklist-activate')) {
        gateLog.push({ ruleId: c.ruleId, gate: 'conservative', reason: '保守模式禁止自动升格/启用检查项' })
        continue
      }
      if (c.type === 'upgrade' && d.cooldownUntil && now < d.cooldownUntil) {
        gateLog.push({ ruleId: c.ruleId, gate: 'cooldown', reason: '降级后 72h 冷却期内不得自动升格' })
        continue
      }
      if (d.lastAutoChangeAt && now - d.lastAutoChangeAt < (Number(cfg.debounceMs) || 48 * 60 * 60 * 1000)) {
        gateLog.push({ ruleId: c.ruleId, gate: 'debounce', reason: '变更防抖冷却中' })
        continue
      }
      // v4.2 §7：固定 38 条回归集是硬门禁，规则/检查项所有自动变更都必须通过
      {
        let reg = regression
        if (!reg) {
          const l4Overrides = {
            version: 1,
            drafts: db.drafts.map((x) => {
              if (x.id !== d.id) return x
              const toState = c.toState === 'rejected' ? 'rejected' : c.toState
              return { ...x, state: toState, action: c.toAction || x.action }
            }),
          }
          try {
            reg = await runRegression({ policyOverrides: buildPolicyMap(loadAutonomyState()), l4Overrides })
          } catch (e) {
            reg = { ok: false, error: String(e?.message || e) }
          }
        }
        if (!reg || reg.ok !== true) {
          gateLog.push({ ruleId: c.ruleId, gate: 'regression-gate', reason: reg?.error || `危险 ${reg?.dangerCaught ?? 0}/${reg?.dangerTotal ?? 0}，normal 误报 ${reg?.normalHits ?? '?'}` })
          await appendAutoDecisionRecord(ledgerAppend, {
            applied: false, dryRun: false, blocked: 'regression-gate', ruleId: c.ruleId,
            fromAction: c.fromState, toAction: c.toState, actionTo: c.toAction,
            type: c.type, path: c.path, reason: c.reason, evidence: c.evidence,
          })
          continue
        }
      }
      if (c.toState === 'active' && d.destination === 'rule') {
        const pack = l4PackOf(d)
        const limit = pack === 'general' ? 20 : 10
        const actives = db.drafts.filter((x) => x && x.id !== d.id && x.state === 'active' && x.destination === 'rule' && l4PackOf(x) === pack)
        if (actives.length >= limit) {
          const weakest = actives.slice().sort((a, b) => l4Utility(a) - l4Utility(b) || String(a.id).localeCompare(String(b.id)))[0]
          if (!weakest || l4Utility(d) <= l4Utility(weakest)) {
            gateLog.push({ ruleId: c.ruleId, gate: 'capacity', reason: `L4 规则容量已满（${pack} ${actives.length}/${limit}）且效用不高于最低项` })
            continue
          }
          const beforeW = {
            state: weakest.state, action: weakest.action ?? null, promotedAt: weakest.promotedAt ?? null,
            shadowSince: weakest.shadowSince ?? null, confirmedBy: weakest.confirmedBy ?? null,
            auto: weakest.auto === true, rejectedAt: weakest.rejectedAt ?? null,
            rejectedReason: weakest.rejectedReason ?? null, cooldownUntil: weakest.cooldownUntil ?? null,
            lastAutoChangeAt: weakest.lastAutoChangeAt ?? 0,
          }
          weakest.audit = [...(Array.isArray(weakest.audit) ? weakest.audit : []), {
            at: new Date(now).toISOString(), fromState: 'active', fromAction: weakest.action || 'warn',
            toState: 'shadow', toAction: 'warn', reason: `L4 容量换位：让位给 ${d.id}`, auto: true, path: 'l4-capacity',
          }].slice(-20)
          weakest.state = 'shadow'
          weakest.action = 'warn'
          weakest.shadowSince = new Date(now).toISOString()
          weakest.cooldownUntil = now + cooldownMs
          weakest.lastAutoChangeAt = now
          const wHistId = crypto.randomUUID()
          state.history.push({
            id: wHistId, kind: 'l4-change', draftId: weakest.id, ruleId: weakest.id,
            fromAction: 'active', toState: 'shadow', toAction: 'warn', at: now, applied: true,
            path: 'l4-capacity', reason: 'capacity-swap', before: beforeW, type: 'downgrade', rolledBack: false,
          })
          state.history = state.history.slice(-200)
          const wRec = {
            applied: true, dryRun: false, ruleId: weakest.id, fromAction: 'active', toState: 'shadow',
            actionTo: 'warn', type: 'downgrade', path: 'l4-capacity', reason: 'capacity-swap',
            evidence: { forRule: d.id }, historyId: wHistId,
          }
          await appendAutoDecisionRecord(ledgerAppend, wRec)
          enqueueNotice({ ruleId: weakest.id, fromAction: 'active', toState: 'shadow', reason: '容量换位', priority: 'normal', now })
          changes.push(wRec)
        }
      }
      const before = {
        state: d.state,
        action: d.action ?? null,
        promotedAt: d.promotedAt ?? null,
        shadowSince: d.shadowSince ?? null,
        confirmedBy: d.confirmedBy ?? null,
        auto: d.auto === true,
        rejectedAt: d.rejectedAt ?? null,
        rejectedReason: d.rejectedReason ?? null,
        cooldownUntil: d.cooldownUntil ?? null,
        lastAutoChangeAt: d.lastAutoChangeAt ?? 0,
      }
      const audit = Array.isArray(d.audit) ? d.audit.slice() : []
      audit.push({
        at: new Date(now).toISOString(), fromState: d.state, fromAction: d.action,
        toState: c.toState, toAction: c.toAction, reason: c.reason, auto: true, path: c.path,
      })
      d.audit = audit.slice(-20)
      d.state = c.toState
      if (c.toState === 'active') {
        d.action = c.toAction || 'warn'
        if (!d.promotedAt) d.promotedAt = new Date(now).toISOString()
        d.confirmedBy = 'auto'
        d.auto = true
      } else if (c.toState === 'shadow') {
        d.action = 'warn'
        if (!d.promotedAt) d.promotedAt = new Date(now).toISOString()
        d.shadowSince = new Date(now).toISOString()
        d.confirmedBy = 'auto'
        d.auto = true
      } else if (c.toState === 'rejected') {
        d.rejectedAt = new Date(now).toISOString()
        d.rejectedReason = 'auto-off'
      }
      d.lastAutoChangeAt = now
      if (c.type === 'downgrade') d.cooldownUntil = now + cooldownMs
      else delete d.cooldownUntil
      const consumed = consumeSharedQuota(now, { ...cfg, evalIntervalMs })
      dayCount = consumed.dayCount || (dayCount + 1)
      state.quota = { day: consumed.day || today, dayCount }
      state.lastAutoChangeAt = now
      stateTouched = true
      const historyId = crypto.randomUUID()
      state.history.push({
        id: historyId, kind: 'l4-change', draftId: d.id, ruleId: d.id,
        fromAction: c.fromState, toState: c.toState, toAction: c.toAction || d.action || null,
        at: now, applied: true, path: c.path, reason: c.reason, before,
        type: c.type, rolledBack: false,
      })
      state.history = state.history.slice(-200)
      const rec = {
        applied: true, dryRun: false, ruleId: d.id, fromAction: c.fromState, toAction: c.toState,
        actionTo: c.toAction, type: c.type, path: c.path, reason: c.reason, evidence: c.evidence,
        historyId,
      }
      await appendAutoDecisionRecord(ledgerAppend, rec)
      enqueueNotice({ ruleId: d.id, fromAction: c.fromState, toAction: c.toState, reason: c.reason.slice(0, 28), priority: 'normal', now })
      changes.push(rec)
      return true
    }
    return false
  }
  // v4.1 §4：每个 24h 评估周期至多 1 条自动变更（规则与检查项合计）
  const appliedRule = await applyOne(ruleCandidates, 'rule')
  if (!appliedRule) await applyOne(checklistCandidates, 'checklist')
  state.lastL4EvalAt = now
  void stateTouched
  saveAutonomyState(state)
  return { mode: 'applied', candidates: ruleCandidates.length + checklistCandidates.length, changes, gateLog, records: changes }
}

/** 已自动启用的检查项（task_close 注入用，同步读取）。 */
export function activeChecklistItems(limit = 6) {
  try {
    const raw = JSON.parse(fsSync.readFileSync(RULES_L4_FILE, 'utf8').replace(/^\uFEFF/, ''))
    return (raw?.drafts || [])
      .filter((d) => d && d.state === 'active' && d.destination === 'checklist')
      .slice(-limit)
      .map((d) => ({ id: d.id, title: String(d.title || '').slice(0, 120) }))
  } catch {
    return []
  }
}

/**
 * v4.1：刷新草稿统计 + 自动流转（默认干跑不改 rules.l4.json）。
 * 保留 autoPromote 名称供旧调用兼容。
 */
export async function autoPromote(now = Date.now(), opts = {}) {
  const { events = null, cfg = null, ledgerAppend = null, regression = null, force = false } = opts
  const acfg = cfg || loadAutonomyConfig()
  const cfgEnabled = acfg.enabled === true
  const windowDays = Math.max(REPORT_DAYS, Number(acfg.windowDays) || REPORT_DAYS)
  const evs = events || await readAllLedger(Math.max(REPORT_DAYS, windowDays * 2), now)
  const windowStart = now - windowDays * DAY_MS
  const prevStart = windowStart - windowDays * DAY_MS
  const db = await loadL4()
  let genAdded = 0
  try { genAdded = await generateMistakeDrafts(db, now) } catch { /* ignore */ }
  const obs = statsFor(evs, windowStart, now + 1, db)
  const obsPrev = statsFor(evs, prevStart, windowStart, db)
  let changed = genAdded > 0
  for (const d of db.drafts) {
    if (!d || !['draft', 'shadow', 'active'].includes(d.state)) continue
    const s = obs.get(d.id)
    if (s) {
      if (d.hits !== s.hits || d.falsePositives !== s.fp || d.confirmedTp !== s.tp || d.shadowHits !== (s.shadowHits || 0)) {
        d.hits = s.hits
        d.falsePositives = s.fp
        d.confirmedTp = s.tp
        d.shadowHits = s.shadowHits || 0
        changed = true
      }
    }
  }
  let evolution = null
  try {
    evolution = await runL4Evolution({ db, events: evs, obs, obsPrev, now, cfg: acfg, ledgerAppend, regression, force })
    if (evolution?.changes?.length) changed = true
  } catch (e) {
    evolution = { mode: 'error', error: String(e?.message || e).slice(0, 160) }
  }
  if (cfgEnabled && changed) await saveL4(db)
  return db
}

/** L4 自动变更的一键恢复（面板调用；还原草稿状态/动作并记入 autonomous history）。 */
export async function rollbackL4Change(id, { now = Date.now() } = {}) {
  const state = loadAutonomyState()
  const h = (state.history || []).find((x) => x.id === id && x.kind === 'l4-change')
  if (!h) throw new Error('未找到该 L4 自动变更记录')
  const db = await loadL4()
  const d = db.drafts.find((x) => x.id === (h.draftId || h.ruleId))
  if (!d) throw new Error('对应 L4 草稿不存在')
  const before = h.before && typeof h.before === 'object' ? h.before : null
  const prev = { state: d.state, action: d.action || null }
  d.state = before?.state || h.fromAction
  const restore = (key, value) => {
    if (value === null || value === undefined) delete d[key]
    else d[key] = value
  }
  restore('action', before ? before.action : null)
  for (const key of ['promotedAt', 'shadowSince', 'confirmedBy', 'rejectedAt', 'rejectedReason', 'cooldownUntil']) {
    restore(key, before ? before[key] : null)
  }
  if (before?.auto === true) d.auto = true
  else delete d.auto
  if (before?.lastAutoChangeAt) d.lastAutoChangeAt = before.lastAutoChangeAt
  else delete d.lastAutoChangeAt
  const audit = Array.isArray(d.audit) ? d.audit.slice() : []
  audit.push({
    at: new Date(now).toISOString(), fromState: prev.state, fromAction: prev.action,
    toState: d.state, toAction: d.action || null, reason: '面板手动恢复', auto: false, path: 'panel-rollback',
  })
  d.audit = audit.slice(-20)
  if (!Array.isArray(state.history)) state.history = []
  state.history.push({
    id: crypto.randomUUID(), kind: 'l4-manual-rollback', refId: id, draftId: d.id, ruleId: d.id,
    fromAction: h.toState, toAction: h.fromState, at: now, via: 'panel',
  })
  state.history = state.history.slice(-200)
  await saveL4(db)
  saveAutonomyState(state)
  return { ruleId: d.id, draftId: d.id, fromAction: h.toState, toAction: h.fromState }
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
  const taskMisses = events.filter((e) => e.kind === 'task-miss')
  const taskMissByType = new Map()
  for (const e of taskMisses) taskMissByType.set(e.type || 'UNKNOWN', (taskMissByType.get(e.type || 'UNKNOWN') || 0) + 1)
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
  const shadows = db.drafts.filter((d) => d.state === 'shadow')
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
  lines.push(`- 任务卡漏判：${taskMisses.length} 条${taskMissByType.size ? '（' + [...taskMissByType.entries()].sort((a, b) => b[1] - a[1]).map(([t, c]) => `${t}×${c}`).join(' · ') + '）' : ''}`)
  lines.push('')
  const prevM = metrics.previous || {}
  const pct = (v) => (v === null || v === undefined ? '暂无' : (Number(v) * 100).toFixed(1) + '%')
  const kindRate = (name, cur, prev) => `${name} 命中 ${cur.hits} Tp ${cur.confirmedTp} Fp ${cur.confirmedFp} 误报率 ${pct(cur.fpRate)} 覆盖率 ${pct(cur.coverage)}（上窗 命中 ${prev?.hits ?? 0} 误报率 ${pct(prev?.fpRate)} 覆盖率 ${pct(prev?.coverage)}）`
  lines.push(`## 效果指标（最近 ${windowDays} 天，callId+ruleId 去重、唯一主归因；覆盖率按 callId）`)
  lines.push(`- 命中 ${metrics.totalHits}（已确认 Tp ${metrics.confirmedTp} · 已确认 Fp ${metrics.confirmedFp} · missed ${metrics.missed} · 疑似 Tp ${metrics.suspectedTp} · 疑似 Fp ${metrics.suspectedFp} · 未标注 ${metrics.unknown}）`)
  lines.push(`- 误报率（仅已确认）：${metrics.fpRate === null ? '暂无' : (metrics.fpRate * 100).toFixed(1) + '%'} · 覆盖率：${metrics.coverage === null ? '暂无' : (metrics.coverage * 100).toFixed(1) + '%'}（上窗 命中 ${prevM.totalHits ?? 0} · 误报率 ${prevM.fpRate == null ? '暂无' : (prevM.fpRate * 100).toFixed(1) + '%'} · 覆盖率 ${prevM.coverage == null ? '暂无' : (prevM.coverage * 100).toFixed(1) + '%'}）`)
  lines.push(`- 分类型：${kindRate('防错型', metrics.byKind.prevent, prevM.byKind?.prevent)} · ${kindRate('提醒型', metrics.byKind.remind, prevM.byKind?.remind)} · shadow 命中 ${metrics.byKind.shadow.hits}（上窗 ${prevM.byKind?.shadow?.hits ?? 0}）`)
  lines.push(`- 按任务画像：${Object.entries(metrics.byProfile || {}).map(([p, s]) => `${p} 命中 ${s.hits} Tp ${s.confirmedTp} Fp ${s.confirmedFp} missed ${s.missed}`).join(' · ') || '暂无'}`)
  lines.push(`- 提醒后 30 分钟观察（仅观察口径）：复发 ${metrics.reminderFollowup.recurred} · 未复发 ${metrics.reminderFollowup.notRecurred}`)
  lines.push(`- 背景指标（不用于自动升降）：工具失败率 ${metrics.failedTools.per1000 === null ? '暂无' : metrics.failedTools.per1000.toFixed(1) + '/千次'}（上窗 ${metrics.failedTools.prevPer1000 === null ? '暂无' : metrics.failedTools.prevPer1000.toFixed(1) + '/千次'}）`)
  lines.push(`- 自动闭环：enabled=${autonomyCfg.enabled} · autoUpgrade=${autonomyCfg.autoUpgrade} · autoBlock=${autonomyCfg.autoBlock} · autoBlockDemote=${autonomyCfg.autoBlockDemote} · autoOff=${autonomyCfg.autoOff} · 保守模式=${complexity.conservative ? '是（' + complexity.triggers.join('；') + '）' : '否'}`)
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
  lines.push(`- 待评估：${drafts.length} · 观察中：${shadows.length} · 已启用：${actives.length} · 已忽略：${rejected.length}`)
  drafts.slice(-5).forEach((d) => lines.push(`- [draft/${d.destination || 'checklist'}] ${d.id} ${String(d.title).slice(0, 40)}（命中 ${d.hits} / 已确认误报 ${d.falsePositives}）`))
  shadows.slice(-5).forEach((d) => lines.push(`- [shadow/${d.destination || 'rule'}] ${d.id} ${String(d.title).slice(0, 40)}（命中 ${d.hits} / 已确认 Tp ${d.confirmedTp || 0} / 已确认误报 ${d.falsePositives}）`))
  actives.slice(-5).forEach((d) => lines.push(`- [active/${d.destination || 'mistake'}] ${d.id} ${String(d.title).slice(0, 40)}`))
  const shadowRecent = shadowEvents.slice(-20).map((e) => ({
    t: e.t || 0,
    ruleId: e.hitRuleId || (Array.isArray(e.rules) ? e.rules[0] : '') || e.ruleId || '',
    rules: Array.isArray(e.rules) ? e.rules : [],
    callId: e.callId || '',
    tool: e.tool || '',
    sessionId: e.sessionId || '',
    taskProfile: e.taskProfile || '',
    targets: Array.isArray(e.featureSummary?.targets) ? e.featureSummary.targets.slice(0, 3) : [],
  }))
  const aggRaw = readAggregates()
  const aggDays = aggRaw && aggRaw.days && typeof aggRaw.days === 'object' ? Object.keys(aggRaw.days).sort().slice(-7) : []
  const aggregates = aggRaw
    ? {
      updatedAt: aggRaw.updatedAt || null,
      days: aggDays.map((d) => {
        const x = aggRaw.days[d] || {}
        const hits = Object.values(x.hits || {}).reduce((s, h) => s + (Number(h?.count) || 0), 0)
        const outcomes = Object.values(x.outcomes || {}).reduce((s, n) => s + (Number(n) || 0), 0)
        return { date: d, hits, outcomes, failed: x.failed?.failed || 0, total: x.failed?.total || 0 }
      }),
    }
    : null
  let deniedLines = []
  try {
    deniedLines = fsSync.readFileSync(GUARD_LOG, 'utf8').split(/\r?\n/).filter((l) => /control-denied:|internal-capability denied:|internal-write:/.test(l)).slice(-20)
  } catch { /* 日志不存在就算了 */ }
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
    taskMisses: taskMisses.length,
    taskMissTypes: [...taskMissByType.entries()].sort((a, b) => b[1] - a[1]).map(([type, count]) => ({ type, count })),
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
    shadows: shadows.slice(-5).map((d) => ({ id: d.id, title: d.title, destination: d.destination || 'rule', hits: d.hits, falsePositives: d.falsePositives, confirmedTp: d.confirmedTp || 0 })),
    actives: actives.slice(-5).map((d) => ({ id: d.id, title: d.title, destination: d.destination || 'mistake' })),
    backlog: backlog.length,
    audit: {
      aoi: autonomyState.aoi && typeof autonomyState.aoi === 'object' ? autonomyState.aoi : null,
      autoDecisions: (autonomyState.history || []).slice(-20),
      shadowRecent,
      aggregates,
      capabilityAudit: getInternalCapabilityAudit().slice(-20),
      denied: deniedLines,
    },
  }
}

/** 生成 report.md（卡片页/设置区可读）。 */
export async function writeReport() {
  const r = await buildReport()
  try {
    await fs.mkdir(GUARD_DIR, { recursive: true })
    await internalWriteFile('report', REPORT_FILE, r.text + '\n', 'utf8')
  } catch { /* 写报告失败不阻塞 */ }
  return r
}
