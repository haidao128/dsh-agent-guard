// G6 目标快照：写插件 / 动 DSH 配置 / 删关键文件前，把目标拷进 ~/.dsh-agent-guard/restore/。
import fs from 'node:fs/promises'
import path from 'node:path'
import { SNAPSHOT_DIR } from './paths.js'

const MAX_BYTES = 20 * 1024 * 1024
const KEEP_COUNT = 20            // 最多保留 20 份快照
const KEEP_TOTAL_BYTES = 200 * 1024 * 1024  // 总量封顶 200MB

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

async function dirBytes(dir) {
  let total = 0
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) total += await dirBytes(p)
      else if (e.isFile()) total += (await fs.stat(p)).size
      if (total > KEEP_TOTAL_BYTES) break
    }
  } catch { /* 忽略 */ }
  return total
}

// 快照保留策略：最多 20 份，总量封顶 200MB；超了删最老。
export async function pruneSnapshots() {
  let dirs
  try {
    const entries = await fs.readdir(SNAPSHOT_DIR, { withFileTypes: true })
    dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name)
  } catch { return 0 }
  dirs.sort()
  let removed = 0
  while (dirs.length > KEEP_COUNT) {
    const name = dirs.shift()
    await fs.rm(path.join(SNAPSHOT_DIR, name), { recursive: true, force: true }).catch(() => {})
    removed++
  }
  const sizes = []
  let total = 0
  for (const name of dirs) {
    const size = await dirBytes(path.join(SNAPSHOT_DIR, name))
    sizes.push({ name, size })
    total += size
  }
  while (total > KEEP_TOTAL_BYTES && sizes.length) {
    const oldest = sizes.shift()
    await fs.rm(path.join(SNAPSHOT_DIR, oldest.name), { recursive: true, force: true }).catch(() => {})
    total -= oldest.size
    removed++
  }
  return removed
}

export async function takeSnapshot(targets, tag) {
  await fs.mkdir(SNAPSHOT_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const base = path.join(SNAPSHOT_DIR, `${stamp}__${tag.replace(/[^a-zA-Z0-9_-]/g, '_')}`)
  await fs.mkdir(base, { recursive: true })
  const records = []
  let i = 0
  for (const t of targets) {
    const src = path.resolve(t)
    let st
    try { st = await fs.stat(src) } catch { continue }
    if (st.isFile() && st.size > MAX_BYTES) continue
    if (st.isDirectory() && (await dirSize(src)) > MAX_BYTES) continue
    const dest = path.join(base, `${i++}__${path.basename(src)}`)
    try {
      await fs.cp(src, dest, { recursive: true })
      records.push({ src, dest })
    } catch { /* 单个失败不影响其他 */ }
  }
  const meta = {
    createdAt: new Date().toISOString(),
    tag,
    files: records,
    restoreHint: 'node lib/restore-target.mjs --list  /  --restore <快照目录> <序号或名字>',
  }
  await fs.writeFile(path.join(base, 'snapshot.json'), JSON.stringify(meta, null, 2), 'utf8').catch(() => {})
  await pruneSnapshots()
  return { dir: base, records }
}
