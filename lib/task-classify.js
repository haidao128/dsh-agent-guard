// 清醒层（方案：老大 2026-12-09 要求）：纯代码关键词判定用户输入的任务类型。
// - 不调用模型、不进上下文、0 token；关键词表即规则，改表即改判据。
// - 用途：开工前知道这是哪类任务（聊天/写代码/写文档/改配置/发布/排查），
//   让接下来该走 task_brief 的节奏、该先查错题的内容有据可依。

const TYPE_RULES = [
  {
    type: 'publish',
    label: '发布',
    kw: ['发布', 'publish', 'release', 'npm', '发包', '上架', '版本号', 'tag', '推送'],
  },
  {
    type: 'config',
    label: '改配置',
    kw: ['配置', 'config', '设置', '开关', 'openid', '凭据', '环境变量', 'settings', '偏好', 'policy', '权限'],
  },
  {
    type: 'debug',
    label: '排查问题',
    kw: ['排查', '报错', '错误', '异常', '修复', 'bug', '没反应', '不工作', '失败', '崩', '卡住', '为什么'],
  },
  {
    type: 'doc',
    label: '写文档',
    kw: ['文档', '大纲', '方案', '教程', '说明', 'readme', '写个文档', '写份', '总结', '备忘'],
  },
  {
    type: 'code',
    label: '写代码',
    kw: [
      '写', '实现', '改', '加', '删', '重构', '插件', '代码', '脚本', '函数', '组件',
      '.js', '.mjs', '.py', '.ps1', '.ts', '接口', '测试', '补丁',
    ],
  },
]

// 复杂信号：命中即判复杂（与 task_brief 的大纲闸门同一套口径，独立定义避免循环依赖）。
const COMPLEX_KW = [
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

export function classifyTask(goal, where = '', done = '') {
  const text = [goal, where, done].join(' ')
  const complexHits = hitsOf(text, COMPLEX_KW)
  const complex = complexHits.length > 0

  let type = 'chat'
  let label = '普通聊天'
  let typeHits = []
  for (const rule of TYPE_RULES) {
    const hits = hitsOf(text, rule.kw)
    if (hits.length > 0) {
      type = rule.type
      label = rule.label
      typeHits = hits
      break
    }
  }

  return {
    type,
    label,
    complex,
    typeHits,
    complexHits,
  }
}

export function formatClassification(c) {
  const complexText = c.complex ? `复杂（命中：${c.complexHits.join(', ')}）` : '简单'
  const hitText = c.typeHits.length ? `（命中：${c.typeHits.join(', ')}）` : ''
  const advice = c.complex
    ? '先 task_brief 开工卡（含大纲闸门），做完 task_check 对账 + task_close 收尾'
    : '直接做，做完用 task_check 对账；有副作用再 task_close'
  return [
    `任务分级（纯代码，0 token）`,
    `- 类型：${c.label}（${c.type}）${hitText}`,
    `- 复杂度：${complexText}`,
    `- 建议：${advice}`,
  ].join('\n')
}
