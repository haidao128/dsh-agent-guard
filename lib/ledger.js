// append-only 账本：每会话一个 JSONL 文件，串行追加，轮转防膨胀。
// v9.3：单会话 2MB 轮转 + 保留期 90 天 + 全局容量上限（默认 200MB）。
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { LEDGER_DIR } from './paths.js'

export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024
export const DEFAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024
export const DEFAULT_RETENTION_DAYS = 90
const DAY_MS = 24 * 60 * 60 * 1000

export class Ledger {
  constructor(root = LEDGER_DIR, opts = {}) {
    this.root = root
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_FILE_BYTES
    this.maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
    this.retentionDays = opts.retentionDays ?? DEFAULT_RETENTION_DAYS
    this.queues = new Map()
    this.writes = 0
    this.ready = fs.mkdir(root, { recursive: true }).catch(() => {})
  }

  fileOf(sessionId) {
    const safe = String(sessionId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_')
    return path.join(this.root, safe + '.events.jsonl')
  }

  async append(sessionId, record) {
    await this.ready
    const file = this.fileOf(sessionId)
    const event = {
      eventId: crypto.randomUUID(),
      t: Date.now(),
      policyVersion: 'v9.3',
      sessionId: String(sessionId || 'unknown'),
      ...record,
    }
    const line = JSON.stringify(event) + '\n'
    const prev = this.queues.get(file) ?? Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(async () => {
        try {
          const st = await fs.stat(file).catch(() => undefined)
          if (st && st.size > this.maxBytes) {
            const rot = `${file}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`
            await fs.rename(file, rot).catch(() => {})
          }
          await fs.appendFile(file, line, 'utf8')
          this.writes += 1
          if (this.writes % 10 === 0) await this.prune().catch(() => {})
        } catch {
          // 账本失败不阻塞主流程；由 guard.log 兜底。
        }
      })
    this.queues.set(file, next)
    return next
  }

  async _list() {
    try {
      const entries = await fs.readdir(this.root, { withFileTypes: true })
      const out = []
      for (const e of entries) {
        if (!e.isFile()) continue
        if (!e.name.includes('.events.jsonl')) continue
        const full = path.join(this.root, e.name)
        const st = await fs.stat(full).catch(() => undefined)
        if (!st) continue
        const rotated = /\.events\.jsonl\..+/.test(e.name)
        out.push({ path: full, name: e.name, size: st.size, mtimeMs: st.mtimeMs, rotated })
      }
      return out
    } catch {
      return []
    }
  }

  /**
   * 保留期 + 全局容量上限清理。
   * 超限先淘汰最旧的轮转文件（过期原始事件），再淘汰 24 小时前的旧主文件；
   * 不删最近 24 小时的主文件（保护当前会话的必要审计）。
   */
  async prune(now = Date.now()) {
    const files = await this._list()
    if (!files.length) return 0
    const cutoff = now - this.retentionDays * DAY_MS
    let removed = 0
    for (const f of files) {
      if (f.mtimeMs < cutoff) {
        await fs.rm(f.path, { force: true }).catch(() => {})
        if (!files.includes(f)) continue
        removed += 1
      }
    }
    let live = []
    for (const f of files) {
      const st = await fs.stat(f.path).catch(() => undefined)
      if (st) live.push({ ...f, size: st.size, mtimeMs: st.mtimeMs })
    }
    let total = live.reduce((s, f) => s + f.size, 0)
    if (total <= this.maxTotalBytes) return removed
    const candidates = live
      .filter((f) => f.rotated || (now - f.mtimeMs > DAY_MS))
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const f of candidates) {
      if (total <= this.maxTotalBytes) break
      await fs.rm(f.path, { force: true }).catch(() => {})
      total -= f.size
      removed += 1
    }
    return removed
  }

  /** 读保留期内全部轮转文件（按时间排序）。 */
  async readAll(days = this.retentionDays, now = Date.now()) {
    const cutoff = now - days * DAY_MS
    const files = await this._list()
    const events = []
    for (const f of files) {
      let raw
      try { raw = await fs.readFile(f.path, 'utf8') } catch { continue }
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try {
          const ev = JSON.parse(line)
          const t = Number(ev.t) || 0
          if (t >= cutoff) events.push(ev)
        } catch { /* 坏行跳过 */ }
      }
    }
    events.sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0))
    return events
  }

  /** 读某会话最近 n 条事件（含轮转文件）。 */
  async readRecent(sessionId, n = 30) {
    const file = this.fileOf(sessionId)
    const base = path.basename(file)
    const all = (await this._list()).filter((f) => f.name === base || f.name.startsWith(base + '.'))
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
    const events = []
    for (const f of all) {
      let raw
      try { raw = await fs.readFile(f.path, 'utf8') } catch { continue }
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try { events.push(JSON.parse(line)) } catch { /* skip */ }
      }
    }
    events.sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0))
    return events.slice(-n)
  }
}

export async function readLedgerAll(days = DEFAULT_RETENTION_DAYS, { root = LEDGER_DIR, now = Date.now() } = {}) {
  const ledger = new Ledger(root)
  return ledger.readAll(days, now)
}
