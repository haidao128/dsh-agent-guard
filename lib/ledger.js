// append-only 账本：每会话一个 JSONL 文件，串行追加，轮转防膨胀。
import fs from 'node:fs/promises'
import path from 'node:path'
import { LEDGER_DIR } from './paths.js'

const MAX_BYTES = 2 * 1024 * 1024

export class Ledger {
  constructor(root = LEDGER_DIR) {
    this.root = root
    this.queues = new Map()
    this.ready = fs.mkdir(root, { recursive: true }).catch(() => {})
  }

  fileOf(sessionId) {
    const safe = String(sessionId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_')
    return path.join(this.root, safe + '.events.jsonl')
  }

  async append(sessionId, record) {
    await this.ready
    const file = this.fileOf(sessionId)
    const line = JSON.stringify({ t: Date.now(), ...record }) + '\n'
    const prev = this.queues.get(file) ?? Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(async () => {
        try {
          const st = await fs.stat(file).catch(() => undefined)
          if (st && st.size > MAX_BYTES) {
            await fs.rename(file, file + '.1').catch(() => {})
          }
          await fs.appendFile(file, line, 'utf8')
        } catch {
          // 账本失败不阻塞主流程；由 guard.log 兜底。
        }
      })
    this.queues.set(file, next)
    return next
  }

  /** 读最近 n 条事件（只读主文件，轮转前的 .1 不回溯）。 */
  async readRecent(sessionId, n = 30) {
    try {
      const file = this.fileOf(sessionId)
      const raw = await fs.readFile(file, 'utf8')
      const lines = raw.split('\n').filter(Boolean)
      return lines.slice(-n).map((l) => {
        try { return JSON.parse(l) } catch { return null }
      }).filter(Boolean)
    } catch {
      return []
    }
  }
}
