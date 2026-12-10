// 环境知识库：启动时写一份，每轮渲染 ≤200 字速查注入系统提示。
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ENVIRONMENT_FILE, GUARD_DIR, dshHome } from './paths.js'

const KNOWN_PITFALLS = [
  'pwsh 工具执行的是 PowerShell，不是 bash；bash 语法会报语法错',
  'node -e 引号套引号容易出错，复杂脚本先写成 .mjs 再 node 跑',
  '中文输出/文件写 UTF-8；终端 GBK 会把中文变问号',
  'restart_dsh 不能用于加载插件改动，改插件走 profile 重启',
  'run_in_background 的长任务用 job_output 取结果，不要重复起一遍',
  'pwsh Add-Content/Get-Content 写读中文默认 GBK：追加文件用 node 脚本（UTF-8 无 BOM）',
  'QQ 审批卡：QQ 先批会自动关闭桌面卡；桌面先批 QQ 会收到「桌面端已审批」',
  '网络不通先试直连/现有网络，不行再请老大开代理，不要一上传就让他开',
]

let cache = null

export async function ensureEnvironment() {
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
  cache = env
  await fs.writeFile(ENVIRONMENT_FILE, JSON.stringify(env, null, 2) + '\n', 'utf8').catch(() => {})
  return env
}

/** 每轮注入的环境速查（≤200 字）。读失败时给静态兜底文本。 */
export function renderEnvironment() {
  // 老大 2026-12-10 要求常驻提醒：①新要求立刻写大纲 ②记住大纲位置 ③每轮收尾更新并检查大纲（防偏航）。查重确认此前无重复规则。
  const TASK_RULES = '；任务提醒：①老大新增要求立刻写进大纲(outlines/<date>-<slug>.md)，不要只在对话里答应 ②记住本任务大纲位置(task_brief 的 existing / task-state.json) ③每轮对话收尾前必须更新大纲并检查（目标/验收/进度对一遍），发现偏航先改大纲再继续'
  const env = cache
  if (!env) {
    return '环境速查：OS=Windows；shell=pwsh；常见坑：①pwsh 不是 bash ②node -e 引号地狱→写 .mjs ③中文用 UTF-8 ④改插件走 profile 重启 ⑤后台作业用 job_output 取结果' + TASK_RULES
  }
  const tips = env.pitfalls.slice(0, 6).map((t, i) => `${i + 1})${t.split('；')[0]}`).join(' ')
  return `环境速查：${env.os}；shell=${env.shell}；护栏数据=~/.dsh-agent-guard；常见坑：${tips}${TASK_RULES}`
}

export function environmentSummary() {
  return cache
}
