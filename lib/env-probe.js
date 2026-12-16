// v4.3 P1：环境探测状态机（dsh/qq/windows 三个包）。
// 规则：连续成功 2 轮才自动启用；任何一次失败默认停用（绝不自动开）；曾成功本次失败 → 一次性提示；失败后退避再探测。
import fs from 'node:fs'
import { ENV_PROBE_FILE, QQBOT_WORKSPACE } from './paths.js'
import { internalWriteFileSync } from './internal-capability.js'

export const ENV_IDS = ['dsh', 'qq', 'windows']
export const PROBE_INTERVAL_MS = 30 * 1000
const LABELS = { dsh: 'DSH', qq: 'QQ', windows: 'Windows' }

function rawProbe() {
  return {
    dsh: true,
    windows: process.platform === 'win32',
    qq: fs.existsSync(QQBOT_WORKSPACE),
  }
}

function freshPack() {
  return {
    status: 'unknown', enabled: false, okStreak: 0, failStreak: 0,
    hadSuccess: false, lastProbeAt: 0, lastOkAt: 0, lastFailAt: 0, lastEnabledAt: 0,
  }
}

function freshState() {
  return { version: 1, lastProbeAt: 0, packs: {}, pendingMessages: [] }
}

export function loadEnvProbeState() {
  try {
    const raw = JSON.parse(fs.readFileSync(ENV_PROBE_FILE, 'utf8').replace(/^\uFEFF/, ''))
    if (!raw || typeof raw !== 'object') return freshState()
    const state = freshState()
    state.lastProbeAt = Number(raw.lastProbeAt) || 0
    state.pendingMessages = Array.isArray(raw.pendingMessages) ? raw.pendingMessages.slice(-10).map(String) : []
    for (const id of ENV_IDS) {
      const p = raw.packs && raw.packs[id]
      state.packs[id] = p && typeof p === 'object' ? { ...freshPack(), ...p } : freshPack()
    }
    return state
  } catch {
    return freshState()
  }
}

function saveEnvProbeState(state) {
  try {
    fs.mkdirSync(requireDir(ENV_PROBE_FILE), { recursive: true })
    internalWriteFileSync('env-probe', ENV_PROBE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8')
  } catch { /* 探测状态写失败不阻断工具调用 */ }
}

function requireDir(file) {
  return file.replace(/[\\/][^\\/]+$/, '')
}

/** 探测一轮；默认 30s 节流。失败时退避（同样走节流），force 用于启动/测试。 */
export function runEnvProbe({ now = Date.now(), force = false, probe = rawProbe } = {}) {
  const state = loadEnvProbeState()
  const maxFail = Math.max(0, ...ENV_IDS.map((id) => Number(state.packs[id]?.failStreak) || 0))
  const interval = PROBE_INTERVAL_MS * Math.min(20, 2 ** Math.max(0, maxFail - 1))
  if (!force && state.lastProbeAt && now - state.lastProbeAt < interval) {
    return { state, changed: false, messages: [] }
  }
  const raw = probe() || {}
  const messages = []
  for (const id of ENV_IDS) {
    const p = state.packs[id] || freshPack()
    const ok = raw[id]
    if (id === 'dsh') {
      // DSH 宿主内确定启用；仍记录探测状态。
      p.status = ok === true ? 'ok' : 'fail'
      p.enabled = ok === true || p.enabled === true
      if (ok === true) { p.okStreak = (Number(p.okStreak) || 0) + 1; p.failStreak = 0; p.lastOkAt = now; p.hadSuccess = true }
      else { p.failStreak = (Number(p.failStreak) || 0) + 1; p.lastFailAt = now }
    } else if (ok === true) {
      const pristine = p.status === 'unknown' && !p.hadSuccess && !(p.lastFailAt > 0)
      p.okStreak = (Number(p.okStreak) || 0) + 1
      p.failStreak = 0
      p.status = 'ok'
      p.lastOkAt = now
      p.hadSuccess = true
      // 首次探测成功立即启用（兼容既有行为）；一旦发生过失败，恢复必须连续成功 2 轮。
      if (!p.enabled && (p.okStreak >= 2 || pristine)) { p.enabled = true; p.lastEnabledAt = now }
    } else {
      p.okStreak = 0
      p.failStreak = (Number(p.failStreak) || 0) + 1
      p.status = ok === false ? 'fail' : 'error'
      p.lastFailAt = now
      const had = p.hadSuccess === true
      p.enabled = false
      if (had && p.failStreak === 1) messages.push(`环境探测：${LABELS[id]} 包曾探测成功、本次失败，已暂停自动启用`)
    }
    p.lastProbeAt = now
    state.packs[id] = p
  }
  state.lastProbeAt = now
  if (messages.length) {
    state.pendingMessages = [...(state.pendingMessages || []), ...messages].slice(-10)
  }
  saveEnvProbeState(state)
  return { state, changed: true, messages }
}

/** 纯函数版本：根据状态与人工 packs 覆盖，算出有效环境包。 */
export function effectiveEnvPacks(config, state) {
  const st = state || freshState()
  const out = {}
  for (const id of ENV_IDS) {
    const manual = config?.packs?.[id]
    if (typeof manual === 'boolean') { out[id] = manual; continue }
    if (id === 'dsh') { out[id] = st.packs[id] ? st.packs[id].status !== 'fail' : true; continue }
    out[id] = st.packs[id]?.enabled === true
  }
  return out
}

/** 供 detectEnvPacks 使用：节流探测 + 应用人工覆盖；任何异常退回静态探测的保守值。 */
export function getEnvPacks(config, opts = {}) {
  try { runEnvProbe(opts) } catch { /* ignore */ }
  return effectiveEnvPacks(config, loadEnvProbeState())
}

/** 取走待展示的一次性探测失败提示（写进 systemPrompt 后清空）。 */
export function takeEnvProbeMessages() {
  const state = loadEnvProbeState()
  const msgs = Array.isArray(state.pendingMessages) ? state.pendingMessages.slice() : []
  if (msgs.length) {
    state.pendingMessages = []
    saveEnvProbeState(state)
  }
  return msgs
}

export function envProbeStatus() {
  const state = loadEnvProbeState()
  const out = {}
  for (const id of ENV_IDS) {
    const p = state.packs[id] || freshPack()
    out[id] = {
      status: p.status, enabled: p.enabled === true, okStreak: p.okStreak || 0, failStreak: p.failStreak || 0,
      hadSuccess: p.hadSuccess === true, lastProbeAt: p.lastProbeAt || 0, lastOkAt: p.lastOkAt || 0,
    }
  }
  return out
}
