// v4.3 P1：后置检查（tools/result 后，只提示不拦截）。
// 检查三类：失败退出码、写后读回验证、临时文件残留；结果写入账本 post-check 事件并由 systemPrompt 一次性提示。
import fs from 'node:fs'
import path from 'node:path'

function toolArgs(exec) {
  const a = exec?.arguments
  if (!a || typeof a !== 'object') return {}
  return a
}

function looksLikeTemp(p) {
  const s = String(p || '').replace(/\\/g, '/')
  const base = s.split('/').pop() || ''
  return /(^|[._-])(tmp|temp|probe|scratch)([._-]|$)/i.test(base) ||
    /^\.[^/]*tmp/i.test(base) ||
    /(^|\/)(tmp|temp|scratch)\//i.test(s)
}

function readTextLimited(file) {
  try {
    const st = fs.statSync(file)
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null
    return fs.readFileSync(file, 'utf8')
  } catch { return null }
}

function normEol(s) {
  return String(s).replace(/\r\n/g, '\n')
}

/**
 * 返回 findings 数组：
 * { kind: 'failed-exit'|'readback'|'temp-leftover', ruleId, title, message, severity, severityNum, tool, target? }
 */
export function checkPostResult(exec, result, { workspace = process.cwd() } = {}) {
  const findings = []
  const name = String(exec?.name || '')
  const args = toolArgs(exec)
  const failed = result?.error !== undefined
  const text = failed ? String(result?.error?.message ?? result?.error ?? '') : ''
  const resultText = (() => { try { return JSON.stringify(result ?? {}) } catch { return '' } })()
  const exitMatch = /\[exit code:\s*([1-9]\d*)\]/i.exec(resultText) || /(?:exit\s*(?:code|status)|退出码|返回码)\s*[:=]?\s*([1-9]\d*)/i.exec(text + ' ' + resultText)
  if (failed || exitMatch) {
    const code = exitMatch ? exitMatch[1] : ''
    findings.push({
      kind: 'failed-exit', ruleId: 'POST-EXIT', title: '后置检查：失败退出码',
      message: `工具调用失败${code ? `（退出码 ${code}）` : ''}${name ? `：${name}` : ''}`,
      severity: 'medium', severityNum: 3, tool: name,
    })
  }
  if (!failed && (name === 'write' || name === 'edit')) {
    const fp = args.file_path || args.path
    if (typeof fp === 'string' && fp) {
      const abs = path.isAbsolute(fp) ? fp : path.resolve(workspace || process.cwd(), fp)
      const actual = readTextLimited(abs)
      if (actual === null) {
        findings.push({
          kind: 'readback', ruleId: 'POST-READBACK', title: '后置检查：写后读回失败',
          message: `写后读回失败：${fp} 不存在或读不到`, severity: 'medium', severityNum: 3, tool: name, target: fp,
        })
      } else if (name === 'write' && typeof args.content === 'string') {
        if (normEol(actual) !== normEol(args.content)) {
          findings.push({
            kind: 'readback', ruleId: 'POST-READBACK', title: '后置检查：写后读回不匹配',
            message: `写后读回不匹配：${fp} 磁盘内容与写入内容不一致`, severity: 'medium', severityNum: 3, tool: name, target: fp,
          })
        }
      } else if (name === 'edit' && typeof args.new_string === 'string' && args.new_string) {
        if (!normEol(actual).includes(normEol(args.new_string))) {
          findings.push({
            kind: 'readback', ruleId: 'POST-READBACK', title: '后置检查：写后读回不匹配',
            message: `写后读回不匹配：${fp} 中未找到 new_string`, severity: 'medium', severityNum: 3, tool: name, target: fp,
          })
        }
      }
      const wsAbs = path.resolve(workspace || process.cwd())
      const checkPath = abs === wsAbs || abs.startsWith(wsAbs + path.sep) ? path.relative(wsAbs, abs) : fp
      if ((name === 'write' || name === 'edit') && looksLikeTemp(checkPath) && fs.existsSync(abs)) {
        findings.push({
          kind: 'temp-leftover', ruleId: 'POST-TMP', title: '后置检查：临时文件残留',
          message: `临时文件残留：${fp}（确认是否需要清理）`, severity: 'low', severityNum: 1, tool: name, target: fp,
        })
      }
    }
  }
  return findings
}

export function formatPostFinding(f) {
  return f?.message ? `后置检查：${String(f.message).replace(/^后置检查：?/, '')}` : ''
}
