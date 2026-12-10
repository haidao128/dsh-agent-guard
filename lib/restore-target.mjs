#!/usr/bin/env node
// dsh-agent-guard 独立恢复入口：不依赖插件加载，插件坏了也能从快照恢复。
// 用法：
//   node <插件目录>\lib\restore-target.mjs --list
//   node <插件目录>\lib\restore-target.mjs --restore <快照目录> <序号|文件名>
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const ROOT = path.join(os.homedir(), '.dsh-agent-guard', 'restore')

function snapshots() {
  try {
    return fs.readdirSync(ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(ROOT, e.name))
      .sort()
      .reverse()
  } catch {
    return []
  }
}

function readMeta(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'snapshot.json'), 'utf8'))
  } catch {
    return undefined
  }
}

function list() {
  const dirs = snapshots()
  if (!dirs.length) {
    console.log('没有任何快照：' + ROOT)
    return
  }
  for (const dir of dirs) {
    const meta = readMeta(dir)
    console.log(`\n${dir}`)
    if (!meta) { console.log('  (缺 snapshot.json)'); continue }
    console.log(`  ${meta.createdAt}  ${meta.tag}`)
    meta.files.forEach((f, i) => console.log(`  [${i}] ${f.src}  ->  ${f.dest}`))
  }
}

function restore(snapshotDir, which) {
  const meta = readMeta(snapshotDir)
  if (!meta) { console.error('快照缺 snapshot.json：' + snapshotDir); process.exit(1) }
  let file = meta.files
    .find((f) => String(meta.files.indexOf(f)) === String(which) || path.basename(f.dest) === String(which))
  if (!file) file = meta.files[Number(which)]
  if (!file) { console.error('找不到条目：' + which); process.exit(1) }
  fs.mkdirSync(path.dirname(file.src), { recursive: true })
  fs.cpSync(file.dest, file.src, { recursive: true, force: true })
  console.log(`已恢复：${file.dest} -> ${file.src}`)
}

const [, , cmd, arg1, arg2] = process.argv
if (cmd === '--list' || !cmd) list()
else if (cmd === '--restore' && arg1 && arg2) restore(arg1, arg2)
else {
  console.log('用法：node restore-target.mjs --list | --restore <快照目录> <序号|文件名>')
  process.exit(1)
}
