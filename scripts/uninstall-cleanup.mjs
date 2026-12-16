#!/usr/bin/env node
/**
 * dsh-agent-guard 卸载清理
 *
 * 用法：
 *   node scripts/uninstall-cleanup.mjs                      预览：只列会清什么，不改任何东西
 *   node scripts/uninstall-cleanup.mjs --yes                执行：删数据目录 + 清 profile 登记 + 清 node_modules 入口
 *   node scripts/uninstall-cleanup.mjs --yes --keep-data    保留数据目录（只清 profile 登记与入口）
 *   node scripts/uninstall-cleanup.mjs --profile <name|路径> 指定 profile（默认自动探测；>1 个候选时建议显式指定）
 *   node scripts/uninstall-cleanup.mjs --yes --clean-qq-backups  同时删掉旧 QQ 手改版遗留的 _qqbot_approval-channel.bak*.js
 *
 * 说明：
 * - 本脚本只清理 guard 自己的数据与 profile 登记；删插件源码目录需要在本脚本跑完后手动做（脚本本身就在源码目录里）。
 * - 同时支持 DSH_HOME 环境变量；profile 选择优先级：DSH_PROFILE_DIR > --profile > 登记了 guard 的 profile（唯一时）> desktop > 唯一 profile。
 * - 审批双端同步（原 guard approval-sync）已迁到 dsh-housekeeper；本脚本不再检测/恢复 QQ 插件 approval-channel.js 补丁。
 * - --restore-qqbot 已废弃，仅为兼容旧命令保留并提示忽略。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const HOME = os.homedir()
const envPath = (name, fallback) => {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() !== '' ? value : fallback
}
const DSH_HOME = path.resolve(envPath('DSH_HOME', path.join(HOME, '.dsh')))
const GUARD_DIR = path.join(HOME, '.dsh-agent-guard')
const WORKSPACE_DIR = path.join(HOME, '.dsh-qqbot', 'workspace')
const PLUGIN_SOURCE = path.join(DSH_HOME, 'plugins', 'dsh-agent-guard')

let yes = false
let keepData = false
let cleanQQBackups = false
let restoreQQWarn = false
let profileArg = null
for (let i = 0; i < process.argv.length; i++) {
  const a = process.argv[i]
  if (i < 2) continue
  if (a === '--yes') yes = true
  else if (a === '--keep-data') keepData = true
  else if (a === '--clean-qq-backups') cleanQQBackups = true
  else if (a === '--restore-qqbot') restoreQQWarn = true
  else if (a === '--profile') {
    profileArg = process.argv[++i] || ''
    if (!profileArg) { console.error('--profile 需要一个 profile 名或路径'); process.exit(2) }
  } else if (a.startsWith('--profile=')) profileArg = a.slice('--profile='.length)
  else if (a === '--help' || a === '-h') {
    console.log('用法: node scripts/uninstall-cleanup.mjs [--yes] [--keep-data] [--profile <name|path>] [--clean-qq-backups]')
    process.exit(0)
  } else {
    console.error('未知参数：' + a)
    process.exit(2)
  }
}

const profilesRoot = path.join(DSH_HOME, 'profiles')
function listProfileDirs() {
  try {
    return fs.readdirSync(profilesRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(profilesRoot, d.name))
  } catch { return [] }
}
function isProfileDir(dir) {
  return fs.existsSync(path.join(dir, 'cordis.patch.yml')) || fs.existsSync(path.join(dir, 'package.json'))
}
function readProfilePkg(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8').replace(/^\uFEFF/, ''))
  } catch { return null }
}
function hasGuardRegistration(dir) {
  const pkg = readProfilePkg(dir)
  if (!pkg) return false
  const inDeps = Boolean(pkg.dependencies && Object.prototype.hasOwnProperty.call(pkg.dependencies, 'dsh-agent-guard'))
  const bundles = Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
  return inDeps || bundles.includes('dsh-agent-guard')
}
function resolveProfileDir() {
  if (process.env.DSH_PROFILE_DIR) return path.resolve(process.env.DSH_PROFILE_DIR)
  if (profileArg) {
    if (path.isAbsolute(profileArg) || /[\\/]/.test(profileArg)) return path.resolve(profileArg)
    return path.join(profilesRoot, profileArg)
  }
  const all = listProfileDirs().filter(isProfileDir)
  const registered = all.filter(hasGuardRegistration)
  if (registered.length === 1) return registered[0]
  if (registered.length > 1) {
    const desktop = registered.find((d) => path.basename(d) === 'desktop')
    if (desktop) return desktop
    throw new Error('多个 profile 都登记了 dsh-agent-guard：' + registered.join(', ') + '；请用 --profile <name|路径> 指定')
  }
  const desktop = all.find((d) => path.basename(d) === 'desktop')
  if (desktop) return desktop
  if (all.length === 1) return all[0]
  if (all.length === 0) return path.join(profilesRoot, 'desktop')
  throw new Error('多个 profile 且无法判断目标：' + all.join(', ') + '；请用 --profile <name|路径> 指定')
}

let PROFILE_DIR
try {
  PROFILE_DIR = resolveProfileDir()
} catch (e) {
  console.error('错误：' + (e instanceof Error ? e.message : String(e)))
  process.exit(2)
}
const PROFILE_PKG = path.join(PROFILE_DIR, 'package.json')
const NM_ENTRY = path.join(PROFILE_DIR, 'node_modules', 'dsh-agent-guard')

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
function removeLinkOrDir(p) {
  const st = fs.lstatSync(p)
  if (st.isSymbolicLink()) {
    try { fs.unlinkSync(p); return } catch { /* Windows junction */ }
    try { fs.rmdirSync(p); return } catch { /* fallback */ }
  }
  fs.rmSync(p, { recursive: true, force: true })
}

console.log('== dsh-agent-guard 卸载清理 ==')
console.log(yes ? '模式：执行（--yes）' : '模式：预览（加 --yes 才会改）')
console.log('HOME：' + HOME)
console.log('DSH_HOME：' + DSH_HOME)
console.log('profile：' + PROFILE_DIR)
if (restoreQQWarn) console.log('注意：--restore-qqbot 已废弃并忽略（审批双端同步归 dsh-housekeeper，不再属于 guard）')
console.log('')

// 1. 数据目录
if (fs.existsSync(GUARD_DIR)) {
  const s = dirSize(GUARD_DIR)
  console.log('[数据目录] ' + GUARD_DIR + '（' + s.files + ' 个文件，' + fmt(s.total) + '）')
  if (keepData) console.log('  → 保留（--keep-data）')
  else if (yes) {
    fs.rmSync(GUARD_DIR, { recursive: true, force: true })
    console.log('  → 已删除')
  } else console.log('  → 执行时删除')
} else {
  console.log('[数据目录] ' + GUARD_DIR + ' 不存在，跳过')
}

// 2. profile 登记（dependencies + dsh.profile.bundles）
console.log('')
let pkg = null
try { pkg = JSON.parse(fs.readFileSync(PROFILE_PKG, 'utf8').replace(/^\uFEFF/, '')) } catch { /* ignore */ }
if (!pkg) {
  console.log('[profile 登记] 读不到 ' + PROFILE_PKG + '，跳过')
} else {
  const deps = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : null
  const hasDep = Boolean(deps && Object.prototype.hasOwnProperty.call(deps, 'dsh-agent-guard'))
  const bundles = Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : null
  const hasBundle = Boolean(bundles && bundles.includes('dsh-agent-guard'))
  if (!hasDep && !hasBundle) {
    console.log('[profile 登记] 无 dsh-agent-guard 登记，跳过')
  } else {
    console.log('[profile 登记] ' + PROFILE_PKG + '：' + [hasDep ? 'dependencies.dsh-agent-guard' : null, hasBundle ? 'dsh.profile.bundles' : null].filter(Boolean).join(' + '))
    if (yes) {
      if (hasDep) delete pkg.dependencies['dsh-agent-guard']
      if (hasBundle) pkg.dsh.profile.bundles = bundles.filter((x) => x !== 'dsh-agent-guard')
      const tmp = PROFILE_PKG + '.tmp-' + process.pid + '-' + Date.now()
      fs.writeFileSync(tmp, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
      JSON.parse(fs.readFileSync(tmp, 'utf8'))
      fs.renameSync(tmp, PROFILE_PKG)
      console.log('  → 已移除依赖与 bundles 登记（已写回 package.json）')
    } else console.log('  → 执行时移除')
  }
}

// 3. node_modules 入口
console.log('')
if (fs.existsSync(NM_ENTRY)) {
  let isLink = false
  try { isLink = fs.lstatSync(NM_ENTRY).isSymbolicLink() } catch { /* ignore */ }
  console.log('[node_modules 入口] ' + NM_ENTRY + '（' + (isLink ? '符号链接/junction，只删链接不动源码目录' : '实际目录') + '）')
  if (yes) {
    removeLinkOrDir(NM_ENTRY)
    console.log('  → 已移除')
  } else console.log('  → 执行时移除')
} else {
  console.log('[node_modules 入口] 不存在，跳过')
}

// 4. 其它也登记了 guard 的 profile（只提示）
const otherProfiles = listProfileDirs().filter((d) => path.resolve(d) !== path.resolve(PROFILE_DIR) && hasGuardRegistration(d))
if (otherProfiles.length) {
  console.log('')
  console.log('[其它 profile] 这些 profile 也登记了 dsh-agent-guard：' + otherProfiles.join(', '))
  console.log('  如需一并清理，请分别加 --profile <name|路径> 运行')
}

// 5. 旧 QQ 手改版备份（仅提示/可选删除；不碰 approval-channel.js）
const legacyBackups = (() => {
  try {
    return fs.readdirSync(WORKSPACE_DIR)
      .filter((f) => /^_qqbot_approval-channel\.bak.*\.js$/.test(f))
      .map((f) => path.join(WORKSPACE_DIR, f))
  } catch { return [] }
})()
console.log('')
if (legacyBackups.length) {
  console.log('[历史 QQ 补丁备份] ' + legacyBackups.length + ' 个（旧 guard 手改 QQ 审批通道的遗留备份，housekeeper 不使用）')
  for (const f of legacyBackups) {
    if (yes && cleanQQBackups) {
      fs.rmSync(f, { force: true })
      console.log('  → 已删除：' + f)
    } else console.log('  - ' + f)
  }
  if (!(yes && cleanQQBackups)) console.log('  确认无用后可手动删除，或加 --yes --clean-qq-backups 一并删除')
} else {
  console.log('[历史 QQ 补丁备份] 无')
}
console.log('[QQ 插件补丁] 审批双端补丁由 dsh-housekeeper 管理，本脚本不改 approval-channel.js')

// 6. 手动步骤
console.log('')
console.log('== 还需手动完成 ==')
console.log('1) 删除插件源码目录（如存在）：' + PLUGIN_SOURCE)
console.log('   （脚本在源码目录内运行，删目录请在脚本结束后做；npm 安装则在 node_modules 内）')
console.log('2) 若 profile 使用 pnpm/npm 锁文件：本脚本已改 package.json，但锁文件可能仍含旧条目，请按你的包管理器刷新（如 pnpm install）；脚本不自动改锁文件')
console.log('3) 重启 DSH')
console.log('')
console.log('完成' + (yes ? '' : '（预览模式，未做任何修改）'))
