// tests/guard-uninstall.test.mjs — 卸载清理脚本：预览不改、--yes 清 profile/入口、不碰其它数据、--profile 显式选择、旧 QQ 备份隔离
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'scripts', 'uninstall-cleanup.mjs')
const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-uninstall-'))

function mkHome(name) {
  const home = path.join(baseTmp, name)
  fs.mkdirSync(home, { recursive: true })
  return home
}
function mkProfile(home, name, withGuard = true) {
  const dir = path.join(home, '.dsh', 'profiles', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), 'plugins: {}\n')
  const pkg = {
    dependencies: withGuard ? { 'dsh-agent-guard': 'link:../../plugins/dsh-agent-guard', other: '1.0.0' } : { other: '1.0.0' },
    dsh: { profile: { bundles: withGuard ? ['other-bundle', 'dsh-agent-guard'] : ['other-bundle'] } },
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  if (withGuard) {
    const nm = path.join(dir, 'node_modules', 'dsh-agent-guard')
    fs.mkdirSync(nm, { recursive: true })
    fs.writeFileSync(path.join(nm, 'package.json'), '{"name":"dsh-agent-guard"}\n')
  }
  return dir
}
function mkGuardData(home) {
  const dir = path.join(home, '.dsh-agent-guard')
  fs.mkdirSync(path.join(dir, 'ledger'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'guard.json'), '{"enabled":true}\n')
  fs.writeFileSync(path.join(dir, 'ledger', 'a.events.jsonl'), '{}\n')
  return dir
}
function mkLegacyBackup(home, name = '_qqbot_approval-channel.bak-20261209.js') {
  const ws = path.join(home, '.dsh-qqbot', 'workspace')
  fs.mkdirSync(ws, { recursive: true })
  const f = path.join(ws, name)
  fs.writeFileSync(f, '// old guard backup\n')
  return f
}
function run(home, args = []) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      DSH_HOME: path.join(home, '.dsh'),
      DSH_PROFILE_DIR: '',
    },
  })
}

test('卸载清理：预览不改，--yes 清数据/登记/入口，--profile 精确清理，旧 QQ 备份单独可选删', () => {
  const home = mkHome('home1')
  const desktop = mkProfile(home, 'desktop')
  const alt = mkProfile(home, 'alt')
  const guardDir = mkGuardData(home)
  const oldBak = mkLegacyBackup(home)
  const approvalFile = path.join(desktop, 'node_modules', '@tencent-connect', 'dsh-qqbot', 'lib', 'features', 'approval-channel.js')
  fs.mkdirSync(path.dirname(approvalFile), { recursive: true })
  fs.writeFileSync(approvalFile, '// housekeeper managed approval channel\n')

  // 预览：不做任何修改
  const preview = run(home)
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /模式：预览/)
  assert.match(preview.stdout, /已移除依赖与 bundles 登记|执行时移除/)
  assert.match(preview.stdout, /--restore-qqbot 已废弃|审批双端补丁由 dsh-housekeeper 管理/)
  assert.ok(fs.existsSync(guardDir), '预览不应删数据目录')
  assert.ok(fs.existsSync(path.join(desktop, 'node_modules', 'dsh-agent-guard')), '预览不应删入口')
  assert.equal(fs.readFileSync(approvalFile, 'utf8'), '// housekeeper managed approval channel\n', '不应改 QQ 插件文件')
  assert.ok(fs.existsSync(oldBak), '预览不应删旧备份')

  // 执行：两个 profile 都登记时默认选 desktop，只清 desktop
  const exec = run(home, ['--yes'])
  assert.equal(exec.status, 0, exec.stderr)
  assert.match(exec.stdout, /数据目录.*已删除|已删除/s)
  assert.equal(fs.existsSync(guardDir), false, '数据目录应删除')
  assert.equal(fs.existsSync(path.join(desktop, 'node_modules', 'dsh-agent-guard')), false, 'desktop 入口应删除')
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8'))
  assert.equal('dsh-agent-guard' in desktopPkg.dependencies, false)
  assert.deepEqual(desktopPkg.dsh.profile.bundles, ['other-bundle'])
  assert.equal(desktopPkg.dependencies.other, '1.0.0', '其它依赖保留')
  assert.equal(fs.readFileSync(approvalFile, 'utf8'), '// housekeeper managed approval channel\n', '不碰 QQ 插件补丁')
  assert.ok(fs.existsSync(oldBak), '未加 --clean-qq-backups 不删旧备份')
  assert.ok(fs.existsSync(path.join(alt, 'node_modules', 'dsh-agent-guard')), 'alt 不应被动')

  // 单独清 alt
  const altRun = run(home, ['--profile', 'alt', '--yes', '--clean-qq-backups', '--restore-qqbot'])
  assert.equal(altRun.status, 0, altRun.stderr)
  assert.match(altRun.stdout, /--restore-qqbot 已废弃/)
  const altPkg = JSON.parse(fs.readFileSync(path.join(alt, 'package.json'), 'utf8'))
  assert.equal('dsh-agent-guard' in altPkg.dependencies, false)
  assert.equal(fs.existsSync(path.join(alt, 'node_modules', 'dsh-agent-guard')), false)
  assert.equal(fs.existsSync(oldBak), false, '--clean-qq-backups 应删旧备份')

  // 数据目录 + 多 profile 无 desktop 时自动解析报错，显式 --profile 可执行；--keep-data 保留数据
  const home2 = mkHome('home2')
  const work = mkProfile(home2, 'work')
  const alt2 = mkProfile(home2, 'alt2')
  const guardDir2 = mkGuardData(home2)
  const amb = run(home2)
  assert.equal(amb.status, 2)
  assert.match(amb.stderr, /多个 profile 都登记了 dsh-agent-guard/)
  assert.ok(fs.existsSync(guardDir2))
  const one = run(home2, ['--profile', 'alt2', '--yes', '--keep-data'])
  assert.equal(one.status, 0, one.stderr)
  assert.ok(fs.existsSync(guardDir2), '--keep-data 应保留数据')
  assert.equal(fs.existsSync(path.join(alt2, 'node_modules', 'dsh-agent-guard')), false)
  assert.ok(fs.existsSync(path.join(work, 'node_modules', 'dsh-agent-guard')), 'work 不应被动')
})
