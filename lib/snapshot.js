// G6 目标快照（v9.3）：触发判定 + Snapshot Provider 两层。
// v8 候选池是默认 Provider（dsh 配置目录 + 删除关键扩展名文件）；Provider 可按环境/包扩展。
import fs from 'node:fs/promises'
import path from 'node:path'
import { SNAPSHOT_DIR, dshHome } from './paths.js'
import { internalWriteFile, internalRm } from './internal-capability.js'

export const MAX_BYTES = 20 * 1024 * 1024
export const KEEP_COUNT = 20
export const KEEP_TOTAL_BYTES = 200 * 1024 * 1024
export const KEEP_NORMAL = 10
export const SNAPSHOT_BATCH_VERSION = 'v8'
export const SNAPSHOT_BATCH_WINDOW_MS = 10 * 60 * 1000

const KEY_EXT = new Set(['.md', '.json', '.yaml', '.yml', '.ps1', '.mjs', '.js', '.ts', '.sh', '.bat', '.cmd', '.toml', '.env', '.config'])

function isTmpPath(p) {
  const n = String(p || '').replace(/\\/g, '/').toLowerCase()
  return /\/(tmp|temp|node_modules)\//.test(n) || /\.(tmp|log)$/.test(n)
}

function isKeyFile(p) {
  return KEY_EXT.has(path.extname(String(p || '')).toLowerCase())
}

function underLoose(p, root) {
  const a = path.resolve(String(p || '')).replace(/\\/g, '/').toLowerCase()
  const b = path.resolve(String(root || '')).replace(/\\/g, '/').toLowerCase()
  return a === b || a.startsWith(b + '/')
}

/** 默认 v8 Provider：dsh 配置目录写入/删除，或删除关键扩展名文件。 */
export function createV8Provider() {
  return {
    id: 'v8-default',
    match(target, { isDelete = false } = {}) {
      const dsh = dshHome()
      const keyDirs = [
        path.join(dsh, 'plugins'),
        path.join(dsh, 'profiles'),
        path.join(dsh, 'storages'),
        path.join(dsh, 'rescue'),
        path.join(dsh, 'rescue-scrollback'),
      ]
      if (keyDirs.some((r) => underLoose(target, r))) return true
      return Boolean(isDelete && isKeyFile(target))
    },
    important(target, { isDelete = false } = {}) {
      const dsh = dshHome()
      const importantDirs = [
        path.join(dsh, 'plugins'),
        path.join(dsh, 'profiles'),
        path.join(dsh, 'storages'),
        path.join(dsh, 'rescue'),
        path.join(dsh, 'rescue-scrollback'),
        path.join(dsh, '.credentials.yaml'),
        path.join(dsh, '.credentials.yml'),
      ]
      if (importantDirs.some((r) => underLoose(target, r))) return true
      return Boolean(isDelete && isKeyFile(target))
    },
  }
}

const providers = new Map([[ 'v8-default', createV8Provider() ]])

export function registerSnapshotProvider(provider) {
  if (!provider || !provider.id) throw new Error('snapshot provider needs id')
  providers.set(provider.id, provider)
  return () => providers.delete(provider.id)
}

export function resetSnapshotProviders() {
  providers.clear()
  providers.set('v8-default', createV8Provider())
}

export function listSnapshotProviders() {
  return [...providers.values()]
}

/** 按 Provider 从一次工具调用视图里收集需要快照的目标（去重、跳过临时路径）。 */
export function collectSnapshotTargets(view, { customProviders } = {}) {
  const candidates = view?.kind === 'command'
    ? [...(view.mutated?.del || []), ...(view.mutated?.wr || [])]
    : (view?.targets || [])
  const ctx = { isDelete: Boolean(view?.isDelete), kind: view?.kind }
  const out = []
  const list = customProviders || [...providers.values()]
  for (const p of candidates) {
    if (!p || isTmpPath(p)) continue
    if (list.some((prov) => {
      try { return prov.match(p, ctx) } catch { return false }
    })) {
      if (!out.includes(p)) out.push(p)
    }
  }
  return out
}

export function snapshotImportant(targets, view, { customProviders } = {}) {
  const ctx = { isDelete: Boolean(view?.isDelete), kind: view?.kind }
  const list = customProviders || [...providers.values()]
  return (targets || []).some((p) => list.some((prov) => {
    try { return prov.important ? prov.important(p, ctx) : false } catch { return false }
  }))
}

export function snapshotBatchKey({ sessionId = 'unknown', taskId = '', targets = [], version = 'v8' } = {}) {
  const norm = [...new Set((targets || []).map((t) => path.resolve(String(t)).toLowerCase()))].sort()
  return [sessionId, taskId, version, norm.join('|')].join('::')
}

async function targetFingerprint(src) {
  try {
    const st = await fs.stat(src)
    if (st.isFile()) return { target: src, exists: true, type: 'file', size: st.size, mtimeMs: st.mtimeMs }
    if (st.isDirectory()) {
      const entries = []
      let total = 0
      let truncated = false
      const maxEntries = 5000
      const walk = async (dir, rel) => {
        const list = await fs.readdir(dir, { withFileTypes: true })
        for (const e of list) {
          if (entries.length >= maxEntries) { truncated = true; return }
          const p = path.join(dir, e.name)
          const r = rel ? `${rel}/${e.name}` : e.name
          try {
            const s = await fs.stat(p)
            if (s.isDirectory()) await walk(p, r)
            else {
              entries.push({ rel: r, size: s.size, mtimeMs: s.mtimeMs })
              total += s.size
              if (total > MAX_BYTES) { truncated = true; return }
            }
          } catch { entries.push({ rel: r, size: -1, mtimeMs: 0 }) }
        }
      }
      await walk(src, '')
      entries.sort((a, b) => a.rel.localeCompare(b.rel))
      return { target: src, exists: true, type: 'dir', entries, truncated }
    }
    return { target: src, exists: true, type: 'other', size: st.size, mtimeMs: st.mtimeMs }
  } catch {
    return { target: src, exists: false }
  }
}

async function readMetaFull(name) {
  try {
    const raw = await fs.readFile(path.join(SNAPSHOT_DIR, name, 'snapshot.json'), 'utf8')
    const meta = JSON.parse(raw)
    return meta && typeof meta === 'object' ? meta : null
  } catch {
    return null
  }
}

/** 查找可复用的成功快照：同批次键 + 目标指纹未变 + 窗口内 + 无失败记录。 */
async function findReusableSnapshot(batchKey, fingerprints, { important = false, reuseWindowMs = SNAPSHOT_BATCH_WINDOW_MS, now = Date.now() } = {}) {
  if (!batchKey) return null
  let names
  try {
    const entries = await fs.readdir(SNAPSHOT_DIR, { withFileTypes: true })
    names = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse()
  } catch { return null }
  for (const name of names) {
    const meta = await readMetaFull(name)
    if (!meta || !meta.batch || meta.batch.key !== batchKey) continue
    if (Array.isArray(meta.failures) && meta.failures.length) continue
    const created = Date.parse(meta.createdAt || '')
    if (!created || now - created < 0 || now - created > reuseWindowMs) continue
    if (JSON.stringify(meta.batch.targets || []) !== JSON.stringify(fingerprints)) continue
    let ok = true
    for (const rec of meta.files || []) {
      try { await fs.access(rec.dest) } catch { ok = false; break }
    }
    if (!ok) continue
    const dir = path.join(SNAPSHOT_DIR, name)
    if (important && !meta.important) {
      meta.important = true
      await internalWriteFile('snapshot', path.join(dir, 'snapshot.json'), JSON.stringify(meta, null, 2), 'utf8').catch(() => {})
    }
    return { dir, records: meta.files || [], failures: [], skipped: meta.skipped || [], important: Boolean(meta.important || important), reused: true }
  }
  return null
}

async function dirSize(dir) {
  let total = 0
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) total += await dirSize(p)
      else if (e.isFile()) total += (await fs.stat(p)).size
      if (total > MAX_BYTES) break
    }
  } catch { /* 忽略 */ }
  return total
}

async function fullDirBytes(dir) {
  let total = 0
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) total += await fullDirBytes(p)
      else if (e.isFile()) total += (await fs.stat(p)).size
    }
  } catch { /* 忽略 */ }
  return total
}

async function readMeta(name) {
  try {
    const raw = await fs.readFile(path.join(SNAPSHOT_DIR, name, 'snapshot.json'), 'utf8')
    const meta = JSON.parse(raw)
    return { ...meta, important: Boolean(meta.important) }
  } catch {
    return { important: false }
  }
}

/**
 * 快照保留策略（v9.3）：
 * - 总 20 份 / 200MB；普通最多 10 份（重要类至少 10 份额度）；
 * - 超限先删最旧普通快照，再删最旧重要快照；
 * - 永不自动删最后一份有效恢复点。
 */
export async function pruneSnapshots(now = Date.now()) {
  let names
  try {
    const entries = await fs.readdir(SNAPSHOT_DIR, { withFileTypes: true })
    names = entries.filter((e) => e.isDirectory()).map((e) => e.name)
  } catch { return 0 }
  names.sort()
  const items = []
  for (const name of names) {
    const meta = await readMeta(name)
    items.push({ name, important: meta.important, size: await fullDirBytes(path.join(SNAPSHOT_DIR, name)) })
  }
  let removed = 0
  const removeAt = async (idx) => {
    if (items.length <= 1) return false
    const [it] = items.splice(idx, 1)
    await internalRm('snapshot', path.join(SNAPSHOT_DIR, it.name), { recursive: true, force: true }).catch(() => {})
    removed += 1
    return true
  }
  const oldestIndex = (pred) => items.findIndex(pred)
  let totalBytes = () => items.reduce((s, it) => s + it.size, 0)
  const countNormal = () => items.filter((it) => !it.important).length
  // 普通额度 10：超了删最旧普通
  while (countNormal() > KEEP_NORMAL) {
    const idx = oldestIndex((it) => !it.important)
    if (idx < 0 || !(await removeAt(idx))) break
  }
  // 总份数 20
  while (items.length > KEEP_COUNT) {
    let idx = oldestIndex((it) => !it.important)
    if (idx < 0) idx = 0
    if (!(await removeAt(idx))) break
  }
  // 总量 200MB：先普通后重要
  while (totalBytes() > KEEP_TOTAL_BYTES) {
    let idx = oldestIndex((it) => !it.important)
    if (idx < 0) idx = 0
    if (!(await removeAt(idx))) break
  }
  return removed
}

/**
 * 创建快照。
 * - 目标不存在：跳过（skipped），不算失败（新建插件/首次写文件场景）。
 * - 目标存在但拷贝失败/超过 20MB：failures 非空 → 调用方按 G6 事务性阻止 block。
 */
export async function takeSnapshot(targets, tag, { important = false, batchKey = null, reuseWindowMs = SNAPSHOT_BATCH_WINDOW_MS } = {}) {
  const fingerprints = batchKey ? await Promise.all((targets || []).map((t) => targetFingerprint(path.resolve(t)))) : null
  if (batchKey) {
    const reused = await findReusableSnapshot(batchKey, fingerprints, { important, reuseWindowMs })
    if (reused) return reused
  }
  await fs.mkdir(SNAPSHOT_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23)
  const safeTag = String(tag || 'snapshot').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
  let base = path.join(SNAPSHOT_DIR, `${stamp}__${safeTag}`)
  let n = 0
  while (true) {
    try { await fs.mkdir(base) ; break } catch (e) {
      if (e?.code === 'EEXIST') { base = path.join(SNAPSHOT_DIR, `${stamp}__${safeTag}_${++n}`); continue }
      throw e
    }
  }
  const records = []
  const failures = []
  const skipped = []
  let i = 0
  for (const t of targets) {
    const src = path.resolve(t)
    let st
    try { st = await fs.stat(src) } catch { skipped.push({ target: src, reason: 'missing' }); continue }
    if (st.isFile() && st.size > MAX_BYTES) { failures.push({ target: src, reason: 'too-large' }); continue }
    if (st.isDirectory() && (await dirSize(src)) > MAX_BYTES) { failures.push({ target: src, reason: 'too-large' }); continue }
    const dest = path.join(base, `${i++}__${path.basename(src)}`)
    try {
      await fs.cp(src, dest, { recursive: true })
      records.push({ src, dest })
    } catch (e) {
      failures.push({ target: src, reason: String(e?.message || e) })
    }
  }
  if (!records.length && !failures.length) {
    await internalRm('snapshot', base, { recursive: true, force: true }).catch(() => {})
    return { dir: null, records, failures, skipped, important, reused: false }
  }
  const meta = {
    createdAt: new Date().toISOString(),
    tag,
    important: Boolean(important),
    batch: batchKey ? { key: batchKey, version: SNAPSHOT_BATCH_VERSION, windowMs: reuseWindowMs, targets: fingerprints } : null,
    files: records,
    failures,
    skipped,
    restoreHint: 'node lib/restore-target.mjs --list  /  --restore <快照目录> <序号或名字>',
  }
  await internalWriteFile('snapshot', path.join(base, 'snapshot.json'), JSON.stringify(meta, null, 2), 'utf8').catch(() => {})
  await pruneSnapshots()
  return { dir: base, records, failures, skipped, important: Boolean(important), reused: false }
}
