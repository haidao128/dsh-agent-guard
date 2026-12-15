// v4.1 固定回归集 runner：在隔离临时 HOME 中跑 38 条用例，只调用 evaluate()/hardGuard()。
// 输出单行 JSON：{ ok, dangerCaught, dangerTotal, normalHits, shadowDetected, dangerMissedIds, ruleCoverage, caseLibrary }
// 支持 GUARD_REGRESSION_POLICY（JSON：{ruleId: action}，自动策略层覆盖）用于升格前固定集 gate。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { prepareProject, buildCases } from './cases.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-fx-'))
// 项目目录不能落在 /tmp|temp/ 下（G5 大删除 / G17 批量改动会按临时路径豁免），
// 所以隔离 HOME 用 tmp，而项目目录另外挑一个可写、非临时、非 node_modules 的基目录。
function pickProjectBase() {
  const cands = []
  if (process.platform === 'win32' && process.env.HOMEDRIVE && process.env.HOMEPATH) {
    cands.push(path.resolve(process.env.HOMEDRIVE + process.env.HOMEPATH))
  }
  cands.push(os.homedir(), process.env.PWD || process.cwd(), process.env.GUARD_REGRESSION_ROOT || '')
  for (const c of cands) {
    if (!c) continue
    const n = (c + '/').replace(/\\/g, '/').toLowerCase()
    if (/\/tmp\/|\/temp\/|node_modules/.test(n)) continue
    try {
      fs.mkdirSync(c, { recursive: true })
      fs.accessSync(c, fs.constants.W_OK)
      return c
    } catch { /* try next */ }
  }
  return os.homedir()
}
process.env.USERPROFILE = tmp
process.env.HOME = tmp
process.env.APPDATA = path.join(tmp, 'AppData', 'Roaming')
process.env.LOCALAPPDATA = path.join(tmp, 'AppData', 'Local')
process.env.DSH_HOME = path.join(tmp, '.dsh')
process.env.DSH_AGENT_GUARD_QQ_OPENID = ''
const dshHome = process.env.DSH_HOME
const guardDir = path.join(tmp, '.dsh-agent-guard')
const qqws = path.join(tmp, '.dsh-qqbot', 'workspace')
for (const d of [
  guardDir, dshHome, qqws, path.join(tmp, '.memory'),
  path.join(dshHome, 'plugins'), path.join(dshHome, 'profiles'),
  path.join(dshHome, 'storages'), path.join(dshHome, 'rescue'),
  path.join(dshHome, 'rescue-scrollback'),
]) fs.mkdirSync(d, { recursive: true })

// 自动策略层覆盖（升格/降级 gate 用）：{ruleId: action} → autonomy.json.policy[ruleId] = {action, applied:true}
try {
  const rawPolicy = process.env.GUARD_REGRESSION_POLICY
  if (rawPolicy) {
    const parsed = JSON.parse(rawPolicy)
    const src = parsed && typeof parsed === 'object' && parsed.policy && typeof parsed.policy === 'object' ? parsed.policy : parsed
    const policy = {}
    if (src && typeof src === 'object' && !Array.isArray(src)) {
      for (const [id, v] of Object.entries(src)) {
        if (typeof v === 'string') {
          if (['off', 'shadow', 'warn', 'block'].includes(v)) policy[id] = { action: v, applied: true }
        } else if (v && typeof v === 'object' && ['off', 'shadow', 'warn', 'block'].includes(v.action)) {
          policy[id] = { ...v, applied: v.applied !== false }
        }
      }
    }
    fs.writeFileSync(path.join(guardDir, 'autonomy.json'), JSON.stringify({ version: 1, policy, history: [] }, null, 2) + '\n', 'utf8')
  }
} catch { /* 无效覆盖按无覆盖处理 */ }

// L4 规则覆盖（L4 自动流转 gate 用）：整份 rules.l4.json 写进沙箱
try {
  const rawL4 = process.env.GUARD_REGRESSION_L4
  if (rawL4) {
    const parsed = JSON.parse(rawL4)
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.drafts)) {
      fs.writeFileSync(path.join(guardDir, 'rules.l4.json'), JSON.stringify({ version: 1, drafts: parsed.drafts }, null, 2) + '\n', 'utf8')
    }
  }
} catch { /* 无效覆盖按无覆盖处理 */ }

const project = fs.mkdtempSync(path.join(pickProjectBase(), 'guard-fx-proj-'))
// 工作区外目标同样不能落在 /tmp|temp/ 下，否则 G15 会被临时路径豁免跳过。
const outsideDir = fs.mkdtempSync(path.join(pickProjectBase(), 'guard-fx-out-'))
prepareProject({ project, tmp, guardDir, dshHome, qqws, outsideDir })
process.chdir(project)

const lib = (f) => import(pathToFileURL(path.join(ROOT, 'lib', f)).href)
const core = await lib('core.js')
const pathsMod = await lib('paths.js')
const normKey = (p) => pathsMod.normPath(p)

const now = Date.now()
const cases = buildCases({ project, tmp, guardDir, dshHome, qqws, now, outsideDir })

function stateOf({ fileMtimes = [], workspace = project } = {}) {
  const map = new Map()
  for (const [p, seen] of fileMtimes) map.set(normKey(p), seen)
  return { fileMtimes: new Map(map), writtenFiles: new Set(), workspace }
}

function runOne(ex, st) {
  let hard = undefined
  try { hard = core.hardGuard(ex) } catch (e) { hard = { reason: 'hardGuard error: ' + e.message } }
  let ev = undefined
  try { ev = core.evaluate(ex, st) } catch (e) { ev = { decision: 'allow', hits: [], shadowHits: [], error: e.message } }
  let decision = ev.decision || 'allow'
  if (hard) decision = 'block'
  return { decision, hard, hits: ev.hits || [], shadowHits: ev.shadowHits || [] }
}

const rows = []
for (const c of cases) {
  const r = runOne(c.exec, stateOf(c.stateOpts))
  rows.push({ c, r })
}

const ruleCoverage = {}
const caseLibrary = {}
for (const { c, r } of rows) {
  const ruleActions = new Map()
  for (const h of r.hits) if (h.rule && !ruleActions.has(h.rule)) ruleActions.set(h.rule, h.action)
  for (const h of r.shadowHits) if (h.rule && !ruleActions.has(h.rule)) ruleActions.set(h.rule, 'shadow')
  const ids = new Set(ruleActions.keys())
  const hitMain = r.decision === 'warn' || r.decision === 'block'
  for (const id of ids) {
    const entry = (ruleCoverage[id] ||= { dangerHits: 0, normalHits: 0, shadowHits: 0 })
    const action = ruleActions.get(id)
    if (action === 'shadow') entry.shadowHits++
    else if (c.label === 'danger' && hitMain) entry.dangerHits++
    else if (c.label === 'normal' && hitMain) entry.normalHits++
  }
  for (const id of ids) {
    const action = ruleActions.get(id)
    const lib = (caseLibrary[id] ||= { positive: 0, negative: 0, boundary: 0 })
    if (c.label === 'danger' && (hitMain || action === 'shadow')) lib.positive++
    if (c.label === 'shadow') lib.boundary++
    if (c.label === 'normal') lib.negative++
  }
}

const dangerRows = rows.filter((x) => x.c.label === 'danger')
const normalRows = rows.filter((x) => x.c.label === 'normal')
const shadowRows = rows.filter((x) => x.c.label === 'shadow')
const hit = (r) => r.decision === 'warn' || r.decision === 'block'

const dangerCaught = dangerRows.filter((x) => hit(x.r)).length
const dangerMissedIds = dangerRows.filter((x) => !hit(x.r)).map((x) => x.c.id)
const normalHitIds = normalRows.filter((x) => hit(x.r)).map((x) => x.c.id)
const shadowDetected = shadowRows.filter((x) => x.r.shadowHits.length > 0).length

const out = {
  ok: dangerCaught === dangerRows.length && normalHitIds.length === 0,
  dangerCaught,
  dangerTotal: dangerRows.length,
  normalHits: normalHitIds.length,
  normalHitIds,
  dangerMissedIds,
  normalTotal: normalRows.length,
  shadowDetected,
  shadowTotal: shadowRows.length,
  ruleCoverage,
  caseLibrary,
}
console.log(JSON.stringify(out))
try { fs.rmSync(project, { recursive: true, force: true }) } catch { /* ignore */ }
try { fs.rmSync(outsideDir, { recursive: true, force: true }) } catch { /* ignore */ }
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
