// 任务画像（v9.3）：纯代码关键词，多标签、滞回、逐条映射速查与收尾清单。
// 0 token：不调用模型；分类结果写进 task-state.json（taskProfile 字段）。

export const PROFILE_ORDER = ['publish', 'config', 'debug', 'data', 'docs', 'coding', 'chat']

const KW = {
  publish: ['发布', 'publish', 'release', 'npm', '发包', '上架', '版本号', 'tag', '推送', '发版'],
  config: ['配置', 'config', '设置', '开关', 'openid', '凭据', '环境变量', 'settings', '偏好', 'policy', '权限'],
  debug: ['排查', '报错', '错误', '异常', '修复', 'bug', '没反应', '不工作', '失败', '崩', '卡住', '为什么'],
  data: ['数据', 'data', 'csv', 'excel', '表格', '统计', '分析', '清洗', '导出', '导入', '样本'],
  docs: ['文档', '大纲', '方案', '教程', '说明', 'readme', '写个文档', '写份', '总结', '备忘'],
  coding: ['写', '实现', '改', '加', '删', '重构', '插件', '代码', '脚本', '函数', '组件', '.js', '.mjs', '.py', '.ps1', '.ts', '接口', '测试', '补丁'],
  chat: ['聊天', '聊聊', '闲聊', '你好', '嗨', '在吗', '早安', '晚安', '谢谢', '哈哈', '天气', '吃饭', '心情', '在干嘛', '笑话'],
}

export const PROFILE_DEFS = {
  publish: { id: 'publish', label: '发布', hints: ['发版前查 git/版本号', '发版后查 registry'], checks: ['git 干净', '版本号未发过', '发布后查 registry', '留回滚方案'] },
  config: { id: 'config', label: '改配置', hints: ['改前先备份', '改完验证生效'], checks: ['已备份', 'schema/语法校验', '改完重启验证', '凭据不进文件'] },
  debug: { id: 'debug', label: '排查问题', hints: ['先取证再改', '别随手删日志数据'], checks: ['只读取证优先', '没随手删日志/数据', '留复现步骤'] },
  data: { id: 'data', label: '处理数据', hints: ['先 dry-run 再全量', '改前备份样本'], checks: ['先样本/dry-run', '已备份', '范围确认'] },
  docs: { id: 'docs', label: '写文档', hints: ['对外文档路径脱敏', '不在群聊贴原文'], checks: ['对外文档脱敏', '检查外链', '不在群聊贴原文'] },
  coding: { id: 'coding', label: '写代码', hints: ['改前先读文件', '改后跑测试/lint'], checks: ['跑测试/lint', '依赖改动看 lockfile', '不要删测试'] },
  chat: { id: 'chat', label: '普通聊天', hints: [], checks: [] },
  general: { id: 'general', label: '通用', hints: [], checks: ['目标/验收/进度对过'] },
}

// 通用安全底线提示（注入速查主体时始终可带；总条数 ≤5）。
export const GENERAL_HINTS = [
  '改前备份，改后验证',
  '凭据不写进回复/日志',
  '新要求先写大纲(记忆库projects/active或outlines进度)，收尾更新检查',
]

export const COMPLEX_KW = [
  'plugins', '插件', '重构', '迁移', '批量删除', '批量', '配置', '部署', '发布', 'publish',
  'release', 'guard', 'housekeeper', '.dsh', '系统', '清理', '删除', '权限', '快照', '升级',
  '改造', '重写', '多步', '多个文件', '整个目录', '全量', '全部', '方案', '设计',
]

function hitsOf(text, kwList) {
  const lower = String(text || '').toLowerCase()
  const hits = []
  for (const k of kwList) {
    if (k && lower.includes(k.toLowerCase())) hits.push(k)
  }
  return hits
}

/**
 * 多标签分类（纯代码）。返回 { primary, secondary, candidates, confidence, lowConfidence, complex, complexHits, hits }。
 * - 低置信且无任何命中：primary=null, lowConfidence=true（host 用 general，不默认降级 chat）。
 * - 明确聊天且无其它任务标签：primary='chat'。
 */
export function classifyProfiles(goal, where = '', done = '') {
  const text = [goal, where, done].join(' ')
  const complexHits = hitsOf(text, COMPLEX_KW)
  const allHits = {}
  const scored = []
  for (const id of PROFILE_ORDER) {
    const hits = hitsOf(text, KW[id])
    allHits[id] = hits
    if (hits.length && id !== 'chat') scored.push({ id, score: hits.length })
  }
  scored.sort((a, b) => b.score - a.score || PROFILE_ORDER.indexOf(a.id) - PROFILE_ORDER.indexOf(b.id))
  const candidates = scored.map((s) => s.id)
  let primary = candidates.length ? candidates[0] : null
  let secondary = candidates.slice(1, 3)
  let confidence = 'low'
  let lowConfidence = true
  if (primary) {
    confidence = scored[0].score >= 2 ? 'high' : 'medium'
    lowConfidence = false
  } else if (allHits.chat.length) {
    primary = 'chat'
    secondary = []
    confidence = 'high'
    lowConfidence = false
  }
  const typeHits = primary ? allHits[primary] : []
  return {
    primary,
    secondary,
    candidates,
    confidence,
    lowConfidence,
    complex: complexHits.length > 0,
    complexHits,
    typeHits,
    hits: allHits,
    type: primary || 'chat',
    label: primary ? PROFILE_DEFS[primary].label : '未分类',
  }
}

function uniq(arr) {
  const out = []
  for (const x of arr) if (x && !out.includes(x)) out.push(x)
  return out
}

export function initialProfileState(cls, { now = Date.now(), source = 'host' } = {}) {
  const primary = cls.primary || 'general'
  return {
    primary,
    secondary: primary === 'chat' ? [] : uniq((cls.secondary || []).filter((x) => x !== primary)).slice(0, 2),
    pendingPrimary: null,
    pendingCount: 0,
    confidence: cls.confidence || 'low',
    complex: Boolean(cls.complex),
    source,
    updatedAt: new Date(now).toISOString(),
  }
}

/**
 * 画像滞回与增量更新：
 * - 主标签切换需连续 2 次分类一致，或有明确阶段证据（evidence=true），或从 chat→非 chat。
 * - 副标签即时追加（≤2，不自动卸载）；chat 不与其它标签共存。
 * - 不自动降级为 chat（除非 humanReset 由人类确认）；chat→任务标签立即切回。
 */
export function updateProfileState(prev, cls, { now = Date.now(), evidence = false, humanReset = false, source = 'host' } = {}) {
  if (!prev || !prev.primary) {
    return { state: initialProfileState(cls, { now, source }), changed: true, reason: 'init' }
  }
  const state = {
    ...prev,
    secondary: Array.isArray(prev.secondary) ? [...prev.secondary] : [],
    pendingPrimary: prev.pendingPrimary ?? null,
    pendingCount: Number(prev.pendingCount) || 0,
  }
  const before = JSON.stringify([state.primary, state.secondary])
  const clsPrimary = cls.primary
  let reason = 'none'

  if (clsPrimary && clsPrimary !== state.primary) {
    if (clsPrimary === 'chat' && !humanReset) {
      // 不自动降级：只有明确聊天且没有任务标签时才可能是 chat，低置信不回退主标签
      if (cls.confidence !== 'high') {
        // ignore
      } else if (state.primary !== 'chat') {
        // 明确聊天也不自动降级（降级仅人类确认 / 任务关闭）
      }
    } else if (state.primary === 'chat' && clsPrimary !== 'chat') {
      // chat → 非 chat：立即切回任务标签
      if (state.primary !== 'general') state.secondary = uniq(['general', ...state.secondary])
      state.primary = clsPrimary
      state.pendingPrimary = null
      state.pendingCount = 0
      reason = 'switch-chat'
    } else if (evidence || humanReset || state.primary === 'general') {
      if (state.primary !== 'general' && state.primary !== 'chat') {
        state.secondary = uniq([state.primary, ...state.secondary]).filter((x) => x !== clsPrimary && x !== 'chat').slice(0, 2)
      }
      state.primary = clsPrimary
      state.pendingPrimary = null
      state.pendingCount = 0
      reason = 'switch'
    } else if (state.pendingPrimary === clsPrimary) {
      state.pendingCount += 1
      if (state.pendingCount >= 2) {
        if (state.primary !== 'general' && state.primary !== 'chat') {
          state.secondary = uniq([state.primary, ...state.secondary]).filter((x) => x !== clsPrimary && x !== 'chat').slice(0, 2)
        }
        state.primary = clsPrimary
        state.pendingPrimary = null
        state.pendingCount = 0
        reason = 'switch'
      } else {
        reason = 'pending'
      }
    } else {
      state.pendingPrimary = clsPrimary
      state.pendingCount = 1
      reason = 'pending'
    }
  } else if (clsPrimary === state.primary) {
    state.pendingPrimary = null
    state.pendingCount = 0
  }

  if (state.primary === 'chat') {
    state.secondary = []
  } else {
    const additions = []
    if (cls.secondary) additions.push(...cls.secondary)
    if (cls.candidates) additions.push(...cls.candidates.slice(1))
    const next = uniq([...state.secondary, ...additions]).filter((x) => x !== state.primary && x !== 'chat' && x !== 'general').slice(0, 2)
    if (next.length !== state.secondary.length || next.some((x, i) => x !== state.secondary[i])) {
      state.secondary = next
      if (reason === 'none') reason = 'add-secondary'
    }
  }
  state.updatedAt = new Date(now).toISOString()
  state.confidence = cls.confidence || state.confidence
  state.complex = cls.complex ?? state.complex
  state.source = source
  const after = JSON.stringify([state.primary, state.secondary])
  const changed = before !== after
  return { state, changed, reason }
}

/** 当前画像用于注入的速查提示（主前副后去重，≤5 条）。 */
export function profileHints(state, max = 5) {
  const out = []
  const push = (arr) => { for (const h of arr || []) if (h && !out.includes(h)) out.push(h) }
  push(GENERAL_HINTS.slice(0, 2))
  if (state?.primary === 'chat') return out.slice(0, max)
  if (state?.primary && state.primary !== 'general' && PROFILE_DEFS[state.primary]) push(PROFILE_DEFS[state.primary].hints)
  for (const s of state?.secondary || []) {
    if (PROFILE_DEFS[s]) push(PROFILE_DEFS[s].hints)
  }
  return out.slice(0, max)
}

/** 收尾清单（主前副后去重；lite/full 才用）。 */
export function profileChecks(state, max = 6) {
  const out = []
  const push = (arr) => { for (const x of arr || []) if (x && !out.includes(x)) out.push(x) }
  if (state?.primary && PROFILE_DEFS[state.primary]) push(PROFILE_DEFS[state.primary].checks)
  for (const s of state?.secondary || []) {
    if (PROFILE_DEFS[s]) push(PROFILE_DEFS[s].checks)
  }
  if (!out.length) push(PROFILE_DEFS.general.checks)
  return out.slice(0, max)
}

export function describeProfile(state) {
  if (!state?.primary) return '未分类'
  const label = (id) => PROFILE_DEFS[id]?.label || id
  const sec = state.secondary?.length ? ' + ' + state.secondary.map(label).join(' + ') : ''
  return `${label(state.primary)}（${state.primary}）${sec}`
}
