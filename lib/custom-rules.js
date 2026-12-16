// v4.3 P1：声明式自定义规则（rules.json.customRules）。
// 自定义规则不改硬闸判据（G1/G12/G13 仍在 core.js 写死且先评估）；id 必须以 C- 开头，不能覆盖内置/Auto 规则。
const ID_RE = /^C-[A-Za-z0-9_-]{1,40}$/
const ACTIONS = ['shadow', 'warn', 'block']
const PACKS = ['general', 'dsh', 'qq', 'windows']
const SEVERITY = {
  low: { severity: 'low', severityNum: 1 },
  medium: { severity: 'medium', severityNum: 3 },
  high: { severity: 'high', severityNum: 5 },
}
const MATCH_KEYS = ['tools', 'kinds', 'pathGlobs', 'commandRegex', 'textRegex']

function cleanStringList(value, max = 20, maxLen = 160) {
  if (!Array.isArray(value)) return null
  const out = []
  for (const v of value) {
    if (typeof v !== 'string' || !v.trim() || v.length > maxLen) return null
    out.push(v.trim())
    if (out.length > max) return null
  }
  return out
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** 校验 customRules 数组：非法条目丢弃并返回 errors，绝不静默执行坏规则。 */
export function validateCustomRules(raw) {
  const errors = []
  const rules = []
  if (raw === undefined) return { rules, errors }
  if (!Array.isArray(raw)) {
    errors.push('customRules 必须是数组，已忽略')
    return { rules, errors }
  }
  if (raw.length > 50) errors.push(`自定义规则超过 50 条，多出的已忽略`)
  const seen = new Set()
  for (let i = 0; i < raw.length && rules.length < 50; i++) {
    const item = raw[i]
    const where = `customRules[${i}]`
    if (!isPlainObject(item)) { errors.push(`${where} 必须是对象，已忽略`); continue }
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!ID_RE.test(id)) { errors.push(`${where} id 必须以 C- 开头、仅字母数字下划线和横线，已忽略`); continue }
    if (seen.has(id)) { errors.push(`自定义规则 ${id} 重复，已忽略`); continue }
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    if (!title || title.length > 80) { errors.push(`自定义规则 ${id} 需要非空 title（≤80 字），已忽略`); continue }
    if (!ACTIONS.includes(item.action)) { errors.push(`自定义规则 ${id} 的 action 非法，已忽略`); continue }
    const pack = item.pack === undefined ? 'general' : item.pack
    if (!PACKS.includes(pack)) { errors.push(`自定义规则 ${id} 的 pack 非法，已忽略`); continue }
    const severity = item.severity === undefined ? 'medium' : item.severity
    if (!Object.prototype.hasOwnProperty.call(SEVERITY, severity)) { errors.push(`自定义规则 ${id} 的 severity 非法，已忽略`); continue }
    if (!isPlainObject(item.match)) { errors.push(`自定义规则 ${id} 缺少 match 对象，已忽略`); continue }
    for (const k of Object.keys(item.match)) {
      if (!MATCH_KEYS.includes(k)) errors.push(`自定义规则 ${id} 的 match.${k} 未知，已忽略该项`)
    }
    const match = {}
    let conditions = 0
    for (const key of ['tools', 'kinds', 'pathGlobs']) {
      if (item.match[key] !== undefined) {
        const list = cleanStringList(item.match[key])
        if (!list || !list.length) { errors.push(`自定义规则 ${id} 的 match.${key} 必须是非空字符串数组`); continue }
        match[key] = list
        conditions++
      }
    }
    for (const key of ['commandRegex', 'textRegex']) {
      if (item.match[key] !== undefined) {
        const s = String(item.match[key] || '')
        if (!s || s.length > 300) { errors.push(`自定义规则 ${id} 的 match.${key} 非法`); continue }
        try { new RegExp(s, 'i'); match[key] = s; conditions++ } catch (e) { errors.push(`自定义规则 ${id} 的 match.${key} 正则无效：${e.message}`) }
      }
    }
    if (!conditions) { errors.push(`自定义规则 ${id} 没有任何合法匹配条件，已忽略`); continue }
    const clean = {
      id, title, action: item.action, pack, severity, match,
      enabled: item.enabled !== false,
    }
    if (typeof item.message === 'string' && item.message.trim()) clean.message = item.message.trim().slice(0, 300)
    seen.add(id)
    rules.push(clean)
  }
  return { rules, errors }
}

function globToRegExp(glob) {
  let out = ''
  const s = String(glob).replace(/\\/g, '/')
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '*') {
      if (s[i + 1] === '*') { out += '.*'; i++ } else out += '[^/]*'
    } else if (ch === '?') out += '[^/]'
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + out + '$', 'i')
}

function anyPathMatches(globs, paths) {
  for (const g of globs) {
    let re
    try { re = globToRegExp(g) } catch { continue }
    for (const p of paths) {
      if (!p) continue
      const norm = String(p).replace(/\\/g, '/')
      const base = norm.split('/').pop() || norm
      if (re.test(norm) || re.test(base)) return true
    }
  }
  return false
}

function matchRule(rule, view) {
  const m = rule.match || {}
  if (Array.isArray(m.tools) && !m.tools.includes(view.name)) return false
  if (Array.isArray(m.kinds) && !m.kinds.includes(view.kind)) return false
  if (Array.isArray(m.pathGlobs)) {
    const paths = [...new Set([
      ...(Array.isArray(view.targets) ? view.targets : []),
      ...(Array.isArray(view.mutated?.wr) ? view.mutated.wr : []),
      ...(Array.isArray(view.mutated?.del) ? view.mutated.del : []),
    ].filter(Boolean))]
    if (!anyPathMatches(m.pathGlobs, paths)) return false
  }
  if (typeof m.commandRegex === 'string') {
    const cmd = String(view.command || view.args?.command || view.args?.cmd || view.text || '')
    if (!cmd || !new RegExp(m.commandRegex, 'i').test(cmd)) return false
  }
  if (typeof m.textRegex === 'string') {
    const text = String(view.text || view.command || '')
    if (!text || !new RegExp(m.textRegex, 'i').test(text)) return false
  }
  return true
}

/** 基于已校验的 config.customRules 产出命中（core.evaluate 调用）。 */
export function evaluateCustomRules(view, config, { envPacks = {} } = {}) {
  const list = Array.isArray(config?.customRules) ? config.customRules : []
  const out = []
  for (const rule of list) {
    if (!rule || rule.enabled === false) continue
    if (rule.pack && rule.pack !== 'general' && envPacks && envPacks[rule.pack] === false) continue
    let ok = false
    try { ok = matchRule(rule, view) } catch { ok = false }
    if (!ok) continue
    const sev = SEVERITY[rule.severity] || SEVERITY.medium
    out.push({
      // v4.3：自定义规则只能进 shadow/自动验证管道，不能直接 warn/block 生效。
      rule: rule.id, action: 'shadow', intendedAction: rule.action,
      reason: rule.message || `自定义规则：${rule.title}`,
      severity: sev.severity, severityNum: sev.severityNum, title: rule.title, custom: true,
    })
  }
  return out
}
