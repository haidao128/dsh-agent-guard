#!/usr/bin/env node
/**
 * dsh-agent-guard 卸载清理
 *
 * 用法：
 *   node scripts/uninstall-cleanup.mjs              只看会清什么（不删任何东西）
 *   node scripts/uninstall-cleanup.mjs --yes        真正执行（删数据目录 + 打印手动步骤）
 *   node scripts/uninstall-cleanup.mjs --yes --keep-data   删数据目录前保留（只做 QQ 补丁恢复）
 *   node scripts/uninstall-cleanup.mjs --yes --restore-qqbot  同时恢复 QQ 插件的双端审批补丁
 *
 * 说明：本脚本只清理「数据」与「对 QQ 插件的改写」，不碰 profile 登记和插件源码目录
 * （那两步在 npm remove 之后手动删即可，脚本会把命令打印出来）。
 * profile 目录自动探测（DSH_PROFILE_DIR → 带 cordis.patch.yml 的 profile → desktop）；
 * QQ 补丁备份按 workspace 下 `_qqbot_approval-channel.bak*.js` 通配查找，不依赖固定日期文件名。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const HOME = os.homedir()

/** 与运行时一致：优先 DSH_PROFILE_DIR，否则找带 cordis.patch.yml 的 profile，最后退回 desktop */
function resolveProfileDir() {
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  const base = path.join(HOME, '.dsh', 'profiles')
  try {
    const dirs = fs.readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(base, d.name))
    return dirs.find((d) => fs.existsSync(path.join(d, 'cordis.patch.yml')))
      || dirs.find((d) => path.basename(d) === 'desktop')
      || path.join(base, 'desktop')
  } catch {
    return path.join(base, 'desktop')
  }
}

const PROFILE_DIR = resolveProfileDir()
const GUARD_DIR = path.join(HOME, '.dsh-agent-guard')
const PROFILE_PKG = path.join(PROFILE_DIR, 'package.json')
const QQBOT_APPROVAL = path.join(
  PROFILE_DIR, 'node_modules', '@tencent-connect', 'dsh-qqbot', 'lib', 'features', 'approval-channel.js',
)
const WORKSPACE_DIR = path.join(HOME, '.dsh-qqbot', 'workspace')

/** 找 QQ 补丁备份：workspace 下任意 _qqbot_approval-channel.bak*.js（兼容任意日期命名） */
const APPROVAL_BACKUPS = (() => {
  const out = []
  try {
    for (const f of fs.readdirSync(WORKSPACE_DIR)) {
      if (/^_qqbot_approval-channel\.bak.*\.js$/.test(f)) out.push(path.join(WORKSPACE_DIR, f))
    }
  } catch { /* ignore */ }
  return out
})()

const args = new Set(process.argv.slice(2))
const yes = args.has('--yes')
const keepData = args.has('--keep-data')
const restoreQQ = args.has('--restore-qqbot')

function dirSize(p) {
  let total = 0
  let files = 0
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name)
      try {
        if (ent.isDirectory()) walk(full)
        else { total += fs.statSync(full).size; files += 1 }
      } catch { /* skip */ }
    }
  }
  walk(p)
  return { total, files }
}

function fmt(n) {
  if (n > 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
  if (n > 1024) return (n / 1024).toFixed(1) + ' KB'
  return n + ' B'
}

function findBackup() {
  for (const c of APPROVAL_BACKUPS) if (fs.existsSync(c)) return c
  return null
}

console.log('== dsh-agent-guard 卸载清理 ==')
console.log(yes ? '模式：执行（--yes）' : '模式：预览（加 --yes 才会删）')
console.log('')

// 1. 数据目录
if (fs.existsSync(GUARD_DIR)) {
  const s = dirSize(GUARD_DIR)
  console.log('[数据目录] ' + GUARD_DIR + '（' + s.files + ' 个文件，' + fmt(s.total) + '）')
  if (yeaKeep()) console.log('  → 将保留（--keep-data）')
  else if (yes) {
    fs.rmSync(GUARD_DIR, { recursive: true, force: true })
    console.log('  → 已删除')
  } else {
    console.log('  → 执行时删除')
  }
} else {
  console.log('[数据目录] ' + GUARD_DIR + ' 不存在，跳过')
}

// 2. QQ 插件补丁
if (fs.existsSync(QQBOT_APPROVAL)) {
  const src = fs.readFileSync(QQBOT_APPROVAL, 'utf8')
  const patched = src.includes('dsh-agent-guard') || src.includes('parkTwoWay')
  console.log('[QQ 插件补丁] ' + (patched ? '检测到双端审批补丁（卸载后需恢复原版）' : '未检测到补丁'))
  if (patched) {
    const bak = findBackup()
    if (!bak) {
      console.log('  ⚠ 没找到备份文件；请重装 @tencent-connect/dsh-qqbot 或从 dsh-qqbot 仓库恢复 approval-channel.js')
    } else if (yes && restoreQQ) {
      fs.copyFileSync(bak, QQBOT_APPROVAL)
      console.log('  → 已用备份恢复：' + bak)
      console.log('  ⚠ 恢复后需重启 DSH 才生效')
    } else if (yes) {
      console.log('  → 备份可用（' + bak + '）；加 --restore-qqbot 可自动恢复')
    } else {
      console.log('  → 备份可用：' + bak + '（执行时加 --restore-qqbot 恢复）')
    }
  }
} else {
  console.log('[QQ 插件补丁] 未找到 QQ 插件文件，跳过')
}

// 3. profile 登记
let pkg = null
try { pkg = JSON.parse(fs.readFileSync(PROFILE_PKG, 'utf8')) } catch { /* ignore */ }
const inDeps = pkg && pkg.dependencies && pkg.dependencies['dsh-agent-guard']
const inBundles = pkg && Array.isArray(pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles)
  && pkg.dsh.profile.bundles.includes('dsh-agent-guard')
console.log('')
console.log('== 还需要手动处理（脚本不碰）==')
console.log('1) profile 登记：' + PROFILE_PKG)
console.log('   dependencies.dsh-agent-guard=' + (inDeps ? '存在（删掉）' : '无') + '，bundles 里' + (inBundles ? '存在' : '无'))
console.log('2) node_modules junction：' + path.join(PROFILE_DIR, 'node_modules', 'dsh-agent-guard'))
console.log('3) 插件源码目录：' + path.join(HOME, '.dsh', 'plugins', 'dsh-agent-guard'))
console.log('4) 建议顺序：npm remove dsh-agent-guard → 删源码目录 → 重启 DSH')
console.log('')
console.log('完成' + (yes ? '' : '（预览模式，未做任何修改）'))

function yeaKeep() { return keepData }
