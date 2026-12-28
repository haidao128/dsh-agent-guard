// v4.3 P2：护栏内部受控写入能力（capability）。
// 只有白名单里的模块身份才能写指定的护栏状态文件；每次写入/拒绝都记审计（模块身份+路径+操作），
// 但绝不记写入正文。agent 工具通道不经过这些 helper，无法继承或伪造模块身份。
import fs from 'node:fs'
import fsP from 'node:fs/promises'
import path from 'node:path'
import {
  GUARD_DIR, LEDGER_DIR, SNAPSHOT_DIR, CHECKS_DIR,
  GUARD_LOG, GUARD_CONFIG, RULES_FILE, RULES_L4_FILE, MISTAKES_FILE, ENVIRONMENT_FILE,
  EXEMPTIONS_FILE, TASK_STATE_FILE, PENDING_TASK_FILE, PENDING_CHECK_FILE, GUARD_INSTANCE_FILE, REPORT_FILE,
  AUTONOMY_FILE, AUTONOMY_NOTICES_FILE, AGGREGATES_FILE, OUTCOMES_ARCHIVE_FILE,
  ENV_PROBE_FILE, QUOTA_FILE, under,
} from './paths.js'

const CHECKS_INGESTED_FILE = path.join(GUARD_DIR, 'checks-ingested.json')

/** 模块身份 → 允许的文件/目录 + 操作。目录类条目允许其下任意文件；文件条目另允许原子写临时件（.tmp-/.lock）。 */
export const INTERNAL_CAPABILITY_WHITELIST = Object.freeze({
  'control-plane': { paths: [{ path: GUARD_CONFIG, kind: 'file' }, { path: RULES_FILE, kind: 'file' }], ops: ['write'] },
  'rules-control': { paths: [{ path: RULES_FILE, kind: 'file' }], ops: ['write'] },
  ledger: { paths: [{ path: LEDGER_DIR, kind: 'dir' }], ops: ['write', 'append', 'rename', 'rm'] },
  aggregate: { paths: [{ path: AGGREGATES_FILE, kind: 'file' }, { path: OUTCOMES_ARCHIVE_FILE, kind: 'file' }], ops: ['write', 'append', 'rename', 'rm'] },
  autonomy: { paths: [{ path: AUTONOMY_FILE, kind: 'file' }, { path: AUTONOMY_NOTICES_FILE, kind: 'file' }], ops: ['write', 'rename', 'rm'] },
  l4: { paths: [{ path: RULES_L4_FILE, kind: 'file' }], ops: ['write'] },
  report: { paths: [{ path: REPORT_FILE, kind: 'file' }], ops: ['write'] },
  mistakes: { paths: [{ path: MISTAKES_FILE, kind: 'file' }], ops: ['write'] },
  exemptions: { paths: [{ path: EXEMPTIONS_FILE, kind: 'file' }], ops: ['write'] },
  environment: { paths: [{ path: ENVIRONMENT_FILE, kind: 'file' }], ops: ['write'] },
  'env-probe': { paths: [{ path: ENV_PROBE_FILE, kind: 'file' }], ops: ['write'] },
  pending: { paths: [{ path: TASK_STATE_FILE, kind: 'file' }, { path: PENDING_TASK_FILE, kind: 'file' }, { path: PENDING_CHECK_FILE, kind: 'file' }, { path: GUARD_INSTANCE_FILE, kind: 'file' }], ops: ['write', 'rename', 'rm'] },
  quota: { paths: [{ path: QUOTA_FILE, kind: 'file' }], ops: ['write', 'rename'] },
  snapshot: { paths: [{ path: SNAPSHOT_DIR, kind: 'dir' }], ops: ['write', 'rename', 'rm'] },
  taskguard: { paths: [{ path: CHECKS_DIR, kind: 'dir' }, { path: GUARD_LOG, kind: 'file' }, { path: PENDING_CHECK_FILE, kind: 'file' }, { path: CHECKS_INGESTED_FILE, kind: 'file' }], ops: ['write', 'append', 'rename', 'rm'] },
  log: { paths: [{ path: GUARD_LOG, kind: 'file' }], ops: ['append', 'write'] },
})

const audit = []
const MAX_AUDIT = 500
let sink = null

export function setInternalCapabilityAuditSink(fn) {
  sink = typeof fn === 'function' ? fn : null
}

export function getInternalCapabilityAudit() {
  return audit.slice()
}

export function resetInternalCapabilityAudit() {
  audit.length = 0
}

function entryAllowed(entry, target) {
  const root = entry.path
  if (entry.kind === 'dir') return under(target, root)
  const rootNorm = String(root).replace(/\\/g, '/').toLowerCase()
  const t = String(target).replace(/\\/g, '/').toLowerCase()
  return t === rootNorm || t.startsWith(rootNorm + '.tmp-') || t.startsWith(rootNorm + '.lock')
}

/** 检查模块身份是否被允许写/改该目标；不合法时记录一条拒绝审计并返回原因。 */
export function checkInternalCapability(moduleId, file, op = 'write') {
  const cap = INTERNAL_CAPABILITY_WHITELIST[moduleId]
  const target = String(file || '')
  if (!cap) return { ok: false, reason: 'unknown-module' }
  if (!cap.ops.includes(op)) return { ok: false, reason: 'op-not-allowed' }
  if (!target) return { ok: false, reason: 'empty-path' }
  if (!cap.paths.some((entry) => entryAllowed(entry, target))) return { ok: false, reason: 'path-not-allowed' }
  return { ok: true }
}

function record(moduleId, file, op, ok, reason = '') {
  const item = { at: Date.now(), moduleId: String(moduleId || ''), op: String(op || ''), ok: Boolean(ok), reason: String(reason || ''), file: String(file || '') }
  audit.push(item)
  if (audit.length > MAX_AUDIT) audit.splice(0, audit.length - MAX_AUDIT)
  try { if (sink) sink(item) } catch { /* 审计 sink 失败不影响主流程 */ }
  return item
}

/** 断言能力合法；不合法则记拒绝审计并抛错（调用方捕获或让其拒绝该次内部写入）。 */
export function assertInternalCapability(moduleId, file, op = 'write') {
  const r = checkInternalCapability(moduleId, file, op)
  if (!r.ok) {
    record(moduleId, file, op, false, r.reason)
    const err = new Error(`internal capability denied: ${moduleId} ${op} (${r.reason})`)
    err.code = 'E_GUARD_CAPABILITY'
    throw err
  }
  record(moduleId, file, op, true, '')
  return true
}

export function internalWriteFileSync(moduleId, file, data, options) {
  assertInternalCapability(moduleId, file, 'write')
  return fs.writeFileSync(file, data, options)
}

export async function internalWriteFile(moduleId, file, data, options) {
  assertInternalCapability(moduleId, file, 'write')
  return fsP.writeFile(file, data, options)
}

export function internalAppendFileSync(moduleId, file, data, options) {
  assertInternalCapability(moduleId, file, 'append')
  return fs.appendFileSync(file, data, options)
}

export async function internalAppendFile(moduleId, file, data, options) {
  assertInternalCapability(moduleId, file, 'append')
  return fsP.appendFile(file, data, options)
}

export function internalRenameSync(moduleId, from, to) {
  assertInternalCapability(moduleId, from, 'rename')
  assertInternalCapability(moduleId, to, 'rename')
  return fs.renameSync(from, to)
}

export async function internalRename(moduleId, from, to) {
  assertInternalCapability(moduleId, from, 'rename')
  assertInternalCapability(moduleId, to, 'rename')
  return fsP.rename(from, to)
}

export function internalRmSync(moduleId, target, options) {
  assertInternalCapability(moduleId, target, 'rm')
  return fs.rmSync(target, options)
}

export async function internalRm(moduleId, target, options) {
  assertInternalCapability(moduleId, target, 'rm')
  return fsP.rm(target, options)
}
