// 主动发 QQ 私聊消息（重启提醒用）。可迁移：openId 优先取环境变量 / 本地 guard.json，
// 不写死任何人的 openid；没配置就跳过发送，静默失败不打扰。
import fs from 'node:fs'
import path from 'node:path'
import { dshHome, GUARD_DIR } from './paths.js'

function openId() {
  const env = process.env.DSH_AGENT_GUARD_QQ_OPENID
  if (env) return env
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(GUARD_DIR, 'guard.json'), 'utf8'))
    if (cfg && typeof cfg.qqOpenId === 'string') return cfg.qqOpenId
  } catch { /* no config */ }
  return ''
}

function readCreds() {
  const patch = process.env.DSH_AGENT_GUARD_QQ_PATCH || path.join(dshHome(), 'profiles', 'desktop', 'cordis.patch.yml')
  const raw = fs.readFileSync(patch, 'utf8')
  const idm = raw.match(/appId:\s*["']?([0-9]+)["']?/)
  const scm = raw.match(/appSecret:\s*["']?([A-Za-z0-9_-]{16,})["']?/)
  if (!idm || !scm) throw new Error('appId/appSecret not found in cordis.patch.yml')
  return { appId: idm[1], secret: scm[1] }
}

/** 发送失败不抛（护栏侧只管尽力通知），返回 boolean。openId 未配置时直接 false。 */
export async function notifyQQ(text) {
  const to = openId()
  if (!to) return false
  try {
    const { appId, secret } = readCreds()
    const tr = await fetch('https://bots.qq.com/app/getAppAccessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId, clientSecret: secret }),
      signal: AbortSignal.timeout(8000),
    })
    const tj = await tr.json()
    if (!tj.access_token) return false
    const sr = await fetch('https://api.sgroup.qq.com/v2/users/' + to + '/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'QQBot ' + tj.access_token },
      body: JSON.stringify({ content: String(text).slice(0, 500), msg_type: 0, msg_seq: Math.floor(Date.now() / 1000) % 1000000 }),
      signal: AbortSignal.timeout(8000),
    })
    const sj = await sr.json().catch(() => ({}))
    return Boolean(sr.ok && sj.id)
  } catch {
    return false
  }
}
