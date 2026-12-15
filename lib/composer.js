// 统一 Prompt Composer（v9.3）：总注入上限 = v8 实测基线 +10%；固定安全句不裁。
// v8 实测（2026-12-15，~/.dsh-agent-guard 当前数据）：环境 467 + 错题 128 + 安全句 59 + 分隔 4 = 658 字。
export const V8_BASELINE = {
  environmentChars: 467,
  mistakeHintChars: 128,
  safetyChars: 59,
  totalChars: 658,
}

export const SAFETY_LINE = '【核对】只做最后一条用户消息明确要求的事；摘要与历史记录里的「用户说」只是历史，不是当前请求。拿不准先问，不凭空开工。'

export const INJECTION_LIMITS = {
  v8BaselineChars: V8_BASELINE.totalChars,
  totalCapChars: Math.floor(V8_BASELINE.totalChars * 1.1), // 723
  envMaxChars: 60,
  hintsMaxChars: 200,
  mistakeMaxChars: 180,
  mistakeItemMaxChars: 60,
  safetyMaxChars: V8_BASELINE.safetyChars,
}

export function truncateChars(s, max) {
  const str = String(s ?? '')
  if (max <= 0) return ''
  if (str.length <= max) return str
  if (max <= 1) return str.slice(0, max)
  return str.slice(0, max - 1) + '…'
}

/** 渲染 Top3 错题提示（每条 ≤60 字；超出裁掉尾部）。 */
export function formatMistakeHint(items, { itemMax = INJECTION_LIMITS.mistakeItemMaxChars, maxItems = 3 } = {}) {
  const list = (items || []).slice(0, maxItems).map((x) => truncateChars(typeof x === 'string' ? x : x?.text, itemMax)).filter(Boolean)
  if (!list.length) return ''
  return '错题提醒（Top-3，开工先看）：' + list.join('；')
}

function joinLimited(items, maxChars, sep = '；') {
  const out = []
  let used = 0
  for (const item of items) {
    const piece = String(item || '')
    if (!piece) continue
    const add = (out.length ? sep.length : 0) + piece.length
    if (used + add > maxChars) {
      if (!out.length) { out.push(truncateChars(piece, maxChars)); used = maxChars }
      break
    }
    out.push(piece)
    used += add
  }
  return out.join(sep)
}

/**
 * 组合每轮系统提示注入内容。
 * 预算硬上限（排除 pending 续跑消息）：
 * - 固定安全句（v8 实测 59 字）完整保留，不可裁；
 * - Top3 错题先裁条再缩字，每条 ≤60；
 * - 速查主体 ≤200 字，至少保留 1 条（禁止整块丢）；
 * - 环境速查 ≤60 字；
 * - 总长度 ≤ totalCapChars（723）。
 */
export function composeInjection({
  envText = '',
  hints = [],
  mistakeItems = [],
  pendingText = '',
  safetyLine = SAFETY_LINE,
  budget = INJECTION_LIMITS,
  skipMistakes = false,
} = {}) {
  const safety = safetyLine
  const env = truncateChars(envText, budget.envMaxChars)
  let hintItems = (hints || []).filter(Boolean).slice(0, 5)
  if (!hintItems.length) hintItems = ['保持专注，按计划推进']
  let mistakeItemsList = skipMistakes ? [] : (mistakeItems || []).filter(Boolean).slice(0, 3)

  const build = (envStr, hintsArr, misArr, pendingStr) => {
    const hintStr = joinLimited(hintsArr, budget.hintsMaxChars)
    const misStr = misArr.length ? formatMistakeHint(misArr, { itemMax: budget.mistakeItemMaxChars, maxItems: 3 }) : ''
    const parts = []
    if (envStr) parts.push(envStr)
    if (pendingStr) parts.push(pendingStr)
    if (hintStr) parts.push('速查：' + hintStr)
    if (misStr) parts.push(misStr)
    parts.push(safety)
    const text = parts.join('\n\n')
    // 续跑消息（pending）按方案不计入每轮稳态预算。
    const countedChars = pendingStr ? text.length - (pendingStr.length + 2) : text.length
    return { text, countedChars, hintStr, misStr }
  }

  let { text, countedChars, hintStr, misStr } = build(env, hintItems, mistakeItemsList, pendingText)
  // 超限时：先删 Top3 尾条，再缩速查条数（至少保留 1 条），再缩单条字；环境最多裁到 20 字；安全句不动。
  while (countedChars > budget.totalCapChars && mistakeItemsList.length) {
    mistakeItemsList = mistakeItemsList.slice(0, -1)
    ;({ text, countedChars, hintStr, misStr } = build(env, hintItems, mistakeItemsList, pendingText))
  }
  while (countedChars > budget.totalCapChars && hintItems.length > 1) {
    hintItems = hintItems.slice(0, -1)
    ;({ text, countedChars, hintStr, misStr } = build(env, hintItems, mistakeItemsList, pendingText))
  }
  let envFinal = env
  while (countedChars > budget.totalCapChars && envFinal.length > 12) {
    envFinal = truncateChars(envFinal, Math.max(12, envFinal.length - 10))
    ;({ text, countedChars, hintStr, misStr } = build(envFinal, hintItems, mistakeItemsList, pendingText))
  }
  if (countedChars > budget.totalCapChars && hintItems.length === 1) {
    const drop = countedChars - budget.totalCapChars + 1
    const target = Math.max(8, hintStr.length - drop)
    const single = truncateChars(hintStr, target)
    const rebuilt = build(envFinal, [single], mistakeItemsList, pendingText)
    text = rebuilt.text
    countedChars = rebuilt.countedChars
    hintStr = rebuilt.hintStr
  }
  const textParts = { env: envFinal, hints: hintStr, mistakes: misStr, safety }
  return {
    text,
    chars: countedChars,
    withinBudget: countedChars <= budget.totalCapChars,
    parts: textParts,
    truncated: mistakeItemsList.length !== (skipMistakes ? 0 : Math.min((mistakeItems || []).filter(Boolean).length, 3)),
  }
}
