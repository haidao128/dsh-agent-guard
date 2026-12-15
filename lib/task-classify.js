// 清醒层 / 任务画像（v9.3）：引用 profiles.js 的多标签纯代码分类，保持 v8 导出兼容。
import { classifyProfiles, describeProfile, PROFILE_DEFS } from './profiles.js'

/**
 * 兼容 v8 的 classifyTask：返回单标签字段 + 多标签结果。
 */
export function classifyTask(goal, where = '', done = '') {
  const c = classifyProfiles(goal, where, done)
  return {
    type: c.primary || 'chat',
    label: c.primary ? PROFILE_DEFS[c.primary].label : '未分类',
    complex: c.complex,
    typeHits: c.typeHits,
    complexHits: c.complexHits,
    profiles: { primary: c.primary, secondary: c.secondary, candidates: c.candidates, confidence: c.confidence, lowConfidence: c.lowConfidence },
  }
}

export function formatClassification(c) {
  const complexText = c.complex ? `复杂（命中：${c.complexHits.join(', ')}）` : '简单'
  const main = c.primary || c.type || 'chat'
  const label = c.primary ? PROFILE_DEFS[c.primary]?.label : (c.label || '未分类')
  const sec = (c.secondary || []).map((id) => `${PROFILE_DEFS[id]?.label || id}（${id}）`).join(' + ')
  const hitText = (c.typeHits || c.hits?.[main] || []).length ? `（命中：${(c.typeHits || c.hits?.[main] || []).join(', ')}）` : ''
  const conf = c.confidence ? `；置信：${c.confidence}` : ''
  const advice = c.complex
    ? '先 task_brief 开工卡（含大纲闸门），做完 task_check 对账 + task_close 收尾'
    : '直接做，做完用 task_check 对账；有副作用再 task_close'
  return [
    '任务分级（纯代码，0 token）',
    `- 类型：${label}（${main}）${hitText}${sec ? ' + ' + sec : ''}${conf}`,
    `- 复杂度：${complexText}`,
    `- 建议：${advice}`,
  ].join('\n')
}

export { classifyProfiles, describeProfile }
