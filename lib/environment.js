// 环境知识库（v9.3）：启动时写 environment.json；每轮渲染短环境速查（≤60 字）。
// v8 的 6 条环境坑不再固定全量注入（超预算），改为逐条映射到环境包/任务画像提示：
//   - pwsh 是 PowerShell 不是 bash → coding/windows 提示
//   - 复杂脚本写成 .mjs 再跑 → coding/windows 提示
//   - 中文读写 UTF-8 → coding/docs/data/windows 提示
//   - 改插件/配置走 profile 重启 → config/dsh 提示
//   - 后台长任务用 job_output 取结果 → debug/dsh 提示
//   - QQ 审批双端同步由管家插件负责 → qq 包
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ENVIRONMENT_FILE, GUARD_DIR, dshHome } from './paths.js'
import { internalWriteFile } from './internal-capability.js'

export const KNOWN_PITFALLS = [
  'pwsh 工具执行的是 PowerShell，不是 bash；bash 语法会报语法错',
  'node -e 引号套引号容易出错，复杂脚本先写成 .mjs 再 node 跑',
  '中文输出/文件写 UTF-8；终端 GBK 会把中文变问号',
  'restart_dsh 不能用于加载插件改动，改插件走 profile 重启',
  'run_in_background 的长任务用 job_output 取结果，不要重复起一遍',
  'pwsh Add-Content/Get-Content 写读中文默认 GBK：追加文件用 node 脚本（UTF-8 无 BOM）',
  'QQ 审批卡：双端同步（QQ 先批自动关闭桌面卡；桌面先批 QQ 收到作废通知）由管家插件负责',
  '网络不通先试直连/现有网络，不行再请老大开代理，不要一上传就让他开',
]

/** 6 条环境坑 → 新速查短句映射（按画像挑选，避免固定注入超预算）。 */
export const ENV_HINT_MAP = {
  coding: ['pwsh 是 PowerShell，不是 bash', '复杂脚本写 .mjs 再跑', '中文读写用 UTF-8'],
  config: ['改插件/配置走 profile 重启'],
  debug: ['后台长任务用 job_output 取结果'],
  docs: ['中文输出/文件用 UTF-8'],
  data: ['中文 CSV/文件用 UTF-8'],
  publish: [],
  chat: [],
  windows: ['中文读写用 UTF-8 无 BOM'],
  qq: ['QQ 审批双端同步由管家负责'],
  dsh: ['改插件走 profile 重启', '后台任务用 job_output 取结果'],
}

export function envHintsFor(profileState, envPacks = {}) {
  const out = []
  const add = (arr) => { for (const h of arr || []) if (!out.includes(h)) out.push(h) }
  const p = profileState?.primary
  if (p) add(ENV_HINT_MAP[p])
  for (const s of profileState?.secondary || []) add(ENV_HINT_MAP[s])
  if (envPacks.windows) add(ENV_HINT_MAP.windows)
  if (envPacks.dsh) add(ENV_HINT_MAP.dsh)
  if (envPacks.qq) add(ENV_HINT_MAP.qq)
  return out
}

let cache = null

export async function ensureEnvironment(envPacks = undefined) {
  await fs.mkdir(GUARD_DIR, { recursive: true })
  const env = {
    updatedAt: new Date().toISOString(),
    os: `${os.type()} ${os.release()}`,
    platform: process.platform,
    arch: process.arch,
    shell: process.platform === 'win32' ? 'pwsh' : process.env.SHELL || 'sh',
    node: process.version,
    python: process.platform === 'win32' ? '见 environment.json 的 python 字段（profile node 同目录）' : 'python3',
    dshHome: dshHome(),
    guardDir: GUARD_DIR,
    workspace: process.env.DSH_WORKSPACE || process.cwd(),
    pitfalls: KNOWN_PITFALLS,
  }
  if (envPacks) env.envPacks = envPacks
  cache = env
  await internalWriteFile('environment', ENVIRONMENT_FILE, JSON.stringify(env, null, 2) + '\n', 'utf8').catch(() => {})
  return env
}

/** 每轮注入的环境速查（≤60 字）。读失败时给静态兜底文本。 */
export function renderEnvironment() {
  const env = cache
  if (!env) {
    return `环境速查：${process.platform}；shell=${process.platform === 'win32' ? 'pwsh' : 'sh'}；工具=read/write/run`
  }
  const plat = env.platform === 'win32' ? 'Win' : (env.platform === 'darwin' ? 'mac' : 'Linux')
  const shell = env.shell || (env.platform === 'win32' ? 'pwsh' : 'sh')
  const raw = `环境速查：${plat}；shell=${shell}；工具=read/write/run`
  return raw.length > 60 ? raw.slice(0, 59) + '…' : raw
}

export function environmentSummary() {
  return cache
}

export function setEnvironmentCache(env) {
  cache = env
}
