# dsh-agent-guard

> 当前版本 0.7.9。npm 包名、DSH 插件登记名（`cordis.patch.yml` 的 `id`）与 profile 安装目录名统一为 `dsh-agent-guard`。

DeepSeek Harness 的 Agent 安全护栏：**L1 工具调用前硬拦 + 账本 + L2 收尾自检 + L3 错题提醒 + L4 规则草稿 + 桌面卡片页**。

## 做什么

- **L1 工具调用前检查（G1–G17）**：凭据泄露、危险删除、保护路径写改、重启、路径越界等。硬闸（G1/G12/G13）判定与判据写死在 `lib/core.js`，不依赖 `rules.json` 覆盖；其余规则按数据表定义，支持 `off / shadow / warn / block` 覆盖。G14/G15/G17 默认 shadow，G16 默认 warn。
- **规则模式**：`guard.json.rulesMode` 默认 `v9`；`v8` 只切回旧规则集，不切机制。`guard.json.enabled=false` 关闭全部规则判定（含硬闸）并写 `guard-toggle` 账本日志。
- **自动闭环**：AOI 自动证据推断（`lib/outcome-inference.js`）→ 账本按日聚合 + outcome 独立归档（`lib/aggregate.js`）→ 节流分层（`lib/throttle.js`：high 不节流、medium 冷却一次、low 收尾聚合）→ 自动降噪/升格/L4 全自动流转（受配额、冷却、保守模式、固定回归集 gate 约束）→ 变更通知队列。人工标注「有用/误报/恢复」只是可选纠偏，不是流程必需。
- **账本**：每次工具调用记一条 append-only 事件（`ledger/*.events.jsonl`，含 `eventId`/`policyVersion`，单会话 2MB 轮转，原始保留 365 天，全局上限 200MB）；聚合数据、outcome 归档在原始账本清理后仍保留。
- **L2 收尾工具**：`task_brief`（开工卡：目标/改哪里/完成标准/大纲闸门/Top-K 错题）、`task_check`（收尾对账）、`task_close`（收尾卡：六项自检 + 画像清单合并 + 错误登记 + 反思）、`guard_status`（卡片页数据）。0.7.8 起 `task_close` 的 `lite/full` 必须在 `verify` 给至少 1 条真实自检（`item` + `ok:true/false`）；`verify: []` 或 `ok:null` 会被 `VERIFY_REQUIRED` 拒绝并保留 `task-state`，`mode:'none'` 不受影响。
- **开工硬闸（0.7.7 收窄）**：只拦看起来复杂的无卡写：插件/配置/代码路径、多文件 `apply_patch`、`>2000` 字内容，或同一会话连续第 3 次无卡写（`write` / `edit` / `apply_patch`）。轻量 md/txt 与聊天不受限。每次拦自动记 `task-miss`（`MISSING_TASK_BRIEF`）；有卡后 30 分钟没 `task_check`、2 小时没 `task_close` 也记 `task-miss` 并注入下轮提示。`task-state.json` 绑 `sessionId`（别会话的卡不拦轻量写、复杂写要在本会话重新任务卡）；超过 24 小时自动作废。过期只看 `task_brief` 写卡时间（`startedAt`），每轮画像刷新 `updatedAt` 不续期（0.7.4）。总开关关闭时 `task_*` 工具停用、不写账本（0.7.7）。0.7.8 起 shell 工具（`pwsh`/`run_code` 等）里明显的写操作（重定向、`Set-Content`/`Out-File`/`Remove-Item`、`git apply`、`fs.writeFileSync` 等）也纳入同一开工闸（纯读放行）；事前检查内部异常对写操作改 fail-closed（只读仍放行），总开关关闭仍全放行。`task_close` 的 verify 可用 `ruleId` 或 item 里的子串匹配错题；`confirmed` 也能按 ruleId 成功推进 `successStreak`（corrected 继续累计到 3 归档）。
- **自动续跑（DSH 0.4）**：重启后续跑恢复会话时按会话记录的 `agentPreset` 走 `presets.resolve` + `setup`（`installModelSelection` + `presets.mount`），不再起没有 preset、内置工具缺失的 live agent；preset 解析失败时不 resume。旧版 DSH 无 `agentPresets` 服务时保持旧行为（0.7.4）。0.7.6 修复 `resume` 等待期间被别的 tick `wake` 消费 pending 后仍读 `pending.sessionId` 的竞态：resume 返回后误把成功记成 `resume failed: Cannot read properties of null (reading 'sessionId')`，日志不再抛 TypeError。0.7.7 起用 guard 进程的 `guard-instance.json` 判新进程：任意重启都会在启动时把未收尾任务提升为 pending，自动续跑不再依赖 `restart_dsh` 工具。
- **L3 错题本**：四态 `suspected / confirmed / corrected / archived`，权重 `W = S × R × T`；改正后连续成功 2 次（或 30 天无复发）自动归档。0.7.8 起 `confirmed` 满 14 天无复发由 `reviewMistakes` 冷归档（`archiveReason: confirmed-stale-14d`，不代表已改正，移出 Top-K/待办计数；autonomy 周期含干跑与 `task_close` 都会复核，冻结规则不动）。错题会自动进入 L4 候选（跨 ≥3 会话或同错 ≥5 次）。
- **L4 规则草稿**：复盘结论/独立检查发现/错题自动汇总 → 草稿（`rules.l4.json`，按 semanticKey 去重）→ 规则容量闸门（通用 20 / 环境 10，超限按效用换位降 shadow）→ 两周期零曝光淘汰 → 固定回归集 + shadow→warn 全自动评估。`autonomy.enabled=false` 时只记候选干跑；不设人工确认按钮。0.7.5 起读取旧记录时幂等补齐 `destination`（有 pattern→rule、confirmed 证据→mistake、其余→checklist），缺字段的旧 active 规则重新进入零命中淘汰与误报评估。
- **G6 目标级快照**：触发判定与 Snapshot Provider 分层（默认候选池 Provider）；目标存在但拷贝失败/超 20MB → 事务性 block（目标不存在=skipped，不算失败）。同任务 + 同目标集 + 同版本 + 10 分钟窗口内且无新变更时复用成功快照（快照批次）。保留总 20 份 / 200MB、普通 ≤10 份、重要类独立额度；恢复入口 `lib/restore-target.mjs`。
- **注入预算（Prompt Composer）**：每轮系统提示总上限 = 实测基线 658 字 +10% = 723 字（pending 续跑消息不计入）；固定安全句完整保留、不裁；环境速查 ≤60 字；错题 Top3 每条 ≤60 字；速查至少保留 1 条。`task_brief` Top5 在本会话去重后，系统提示 Top3 不再重复。
- **任务画像**：`task_classify` 为纯代码关键词的多标签分类（0 token，不调模型），主标签切换需滞回（连续两轮一致/阶段证据），不自动降级为 chat；每轮工具结果后重评，`round` 画像不覆盖 `task_brief` 主画像，变化写 `profile-change` 事件。
- **环境探测**：`lib/env-probe.js` 状态机连续成功两轮自动启用、失败默认不启用并一次性提示、失败退避重试、人工覆盖优先。
- **自定义规则（只进 shadow）**：`lib/custom-rules.js` 支持工具/路径/命令/文本/严重度/动作声明；只进 shadow/自动验证管道，不直接生效，不覆盖硬闸；`/api/dsh-agent-guard/rules/trial` 只读试跑、`/api/dsh-agent-guard/rules/shadow` 最近 20 条。
- **shadow 与会话豁免**：`shadow` 命中只记账不提示（不进误报率分母）；会话级豁免 `exemptions.json`（默认 TTL ≤24h，人类经卡片页/授权通道创建，或自动冷却创建 by=auto 的会话级豁免；失败/人工纠正自动取消自动豁免）。
- **审批双端同步（外部）**：由 `dsh-housekeeper` 插件负责安装；本插件不依赖也不安装它。
- **卡片页**：GUI 右下角 🛡️ → 拦截/告警/失败/L4/错题榜、护栏总开关、规则模式/规则覆盖/自定义规则 JSON/试跑/shadow 列表、探测状态、自动闭环状态、只读「审计」tab（AOI 校准/冻结车道、自动决策最近 20、影子最近 20、最近 7 天聚合、内部写入审计、控制面/内部拒绝日志）与可选「有用/误报/恢复」标注（L4 手动确认/忽略已移除）。0.7.9 修复错题榜等长条目在 300px 卡片里被挤成竖排、撑出大片空白（`Row`/`MetricLine` 改弹性换行，value 完整右对齐）。

## 要求

- **DSH 0.4.0-rc.1**（本机 2026-12-28 升级后已验证；使用 `tools`、`systemPrompt`、`webServer`、`agents` 服务）；Node **≥ 20**（`package.json` 的 `engines` 声明）。升级 DSH 后请按「升级后检查」复验。
- QQ 相关功能（重启通知等）是**可选**的：需要 `dsh-qqbot` 插件和 QQ 凭据；openId 从环境变量 `DSH_AGENT_GUARD_QQ_OPENID`、`~/.dsh-agent-guard/guard.json` 的 `qqOpenId`，或卡片页（🛡️ → 「QQ 通知 openid」输入框 / 「从最近私聊识别」）配置，未配置时静默跳过。审批双端同步由 `dsh-housekeeper` 提供。
- **QQ 功能只支持官方 QQ 机器人**：openid 必须是官方 QQ bot 平台下发的私聊 openid；不支持个人 QQ 号、NTQQ 协议端（NapCat 等）或第三方协议下发的 openid。
- 数据都在 `~/.dsh-agent-guard/`（`os.homedir()` 推导），换机器拷贝这个目录即可带走账本/错题本/规则。默认按 Windows 11 + PowerShell 日常环境适配；Linux/macOS 支持 `normPath` 大小写保留、`${VAR}`/`$VAR`/`~` 展开与基础 POSIX 命令路径解析，但未做完整平台验收矩阵。QQ 工作区默认 `~/.dsh-qqbot/workspace`，可用 `DSH_AGENT_GUARD_QQ_WORKSPACE` 覆盖。开工快照脚本按 `$DSH_HOME/rescue/snapshot.mjs` 探测，不存在则跳过（只记 `guard.log`）。
- QQ 通知 openid 优先取环境变量 `DSH_AGENT_GUARD_QQ_OPENID`，其次 `~/.dsh-agent-guard/guard.json` 的 `qqOpenId`；发送凭据默认读 `$DSH_HOME/profiles/desktop/cordis.patch.yml`（desktop profile 假设），profile 名不同时用 `DSH_AGENT_GUARD_QQ_PATCH` 指向实际补丁文件。没配置 openid 时静默跳过通知，不报错。

### 依赖边界

- 本插件自身没有任何审批交互：规则只有「直接拦」「告警记账」两种，不会弹授权卡。
- 不依赖 `dsh-housekeeper`：护栏规则、硬闸、账本、环境速查、L4、卡片页在没装管家时照常工作；只是没有 `restart_dsh` 工具时不会有重启相关的「G7 重启检测」和「重启 QQ 通知」。
- QQ 通知是可选能力，需要 `dsh-qqbot` 插件 + 官方 QQ bot 的私聊 openid；不装 QQ 插件不影响护栏本体。
- 审批双端同步由 `dsh-housekeeper` 负责；guard 更新无需检查该 hook。

## 安装

在 DSH profile 里通过 npm 安装：

```powershell
npm add dsh-agent-guard
```

然后按 profile 的方式启用 bundle（`cordis.patch.yml` 会自动 insert `dsh-agent-guard` 插件，`package.json` 里 `dsh.bundle.patch` 已声明）。重启 DSH 后生效。

也可以按本地插件方式装：把本目录放进 profile 的 `plugins/`，在 profile `package.json` 里加 `dependencies`（`link:` 指向目录）和 `bundles` 列表。

## 数据目录（`~/.dsh-agent-guard/`）

| 文件 | 说明 |
|---|---|
| `guard.json` | 总开关 `{"enabled": true, "rulesMode": "v9"}`，改完即时生效；控制面文件，工具不可改 |
| `rules.json` | 规则覆盖与配置（规则 `action` / `packs` / `protectedPaths` / `thresholds` / `customRules`）；控制面文件，工具不可改 |
| `rules.l4.json` | L4 草稿/观察中/已启用规则（自动流转） |
| `exemptions.json` | 会话级豁免（默认 TTL ≤24h；人类或自动冷却 by=auto） |
| `ledger/<sessionId>.events.jsonl` | 工具调用账本（2MB 轮转、365 天、全局 200MB 上限） |
| `aggregates.json` | 按日聚合 + 风险域/任务画像分桶（原始账本清理后仍保留） |
| `outcomes-archive.json` | 重要人工标注/结果归档 |
| `mistakes.json` | 错题本（四态，含归档） |
| `environment.json` | 环境快照 |
| `env-probe.json` | 环境探测状态机（连续成功/失败、一次性提示） |
| `restore/` | G6 目标快照（总 20 份 / 200MB；普通 ≤10 份） |
| `report.md` | 最新护栏报告 |
| `checks/` | 独立检查 agent 的只读检查产物（唯一允许写入护栏目录的例外） |
| `guard.log` | 运行日志（启动、promote、auto-continue、拒绝审计等） |
| `autonomy.json` | 自动闭环状态：策略、历史、streak、配额、最近周期、L4 评估时间等 |
| `auto-quota.json` | 全局共享自动变更配额 |
| `notices.json` | 自动变更通知队列与限流 |
| `task-state.json` / `pending-task.json` | 续跑任务标记 |
| `pending-check.json` | 排队的独立检查任务 |

## 卸载与清理

**当前 DSH 0.3.0-rc.2 没有插件卸载回调。** DSH 的 `removeBundle` 会先停止 bundle 插件、执行 `pnpm remove` 并刷新 profile；停止插件时 Cordis 只回收它注册的 effect，**不会调用插件定义的清理逻辑，也不会删除 profile 之外的数据目录**。本插件的数据在 `~/.dsh-agent-guard/`，本地 `link:` 安装时源码目录还在 `$DSH_HOME/plugins/dsh-agent-guard`（或安装位置）；这些都必须另行清理，所以现在做不到「在 DSH 里点卸载就自动清干净」。

先运行自带清理脚本，再做 DSH 侧移除：

```powershell
# 插件目录：link 安装是 $DSH_HOME\plugins\dsh-agent-guard，
#           npm 安装是 node_modules\dsh-agent-guard

# 1) 预览：只列会清什么，不删任何东西
node <插件目录>\scripts\uninstall-cleanup.mjs

# 2) 执行：删数据目录 ~/.dsh-agent-guard，并清理 profile 的
#    dependencies/bundles 登记与 node_modules 入口
node <插件目录>\scripts\uninstall-cleanup.mjs --yes

# 保留数据目录，只清登记与入口
node <插件目录>\scripts\uninstall-cleanup.mjs --yes --keep-data

# 多 profile 指定 / 同时清旧 QQ 手改版备份
node <插件目录>\scripts\uninstall-cleanup.mjs --yes --profile publish --clean-qq-backups
```

清理顺序：**先跑清理脚本** → 如果 profile 还登记着插件，在 DSH 里移除插件（本地 link 安装还要删源码目录）→ 按所用包管理器刷新 profile 锁文件 → 重启 DSH。脚本自己就在源码目录里，所以源码目录要在脚本结束后手动删除。`--restore-qqbot` 已废弃并忽略；审批双端同步现归 `dsh-housekeeper`。

## 已知限制

- 只拦 DSH 工具调用；`pwsh` 子进程内部的危险动作靠命令模式识别，可绕（见方案第八节「绕行提醒」）。
- 开工硬闸按工具名拦 `write` / `edit` / `apply_patch`；`pwsh` 的命令式写文件（重定向、`Set-Content` 等）不在硬闸内，仍按已有命令规则检查。
- 桌面会话的审批只在桌面 UI 显示；QQ 会话双端可见（由 `dsh-housekeeper` 负责）。
- 「QQ 先批 → 桌面卡自动关闭」由 `dsh-housekeeper` 的 `approval-sync` 实现；DSH 升级需由管家复核该 hook。
- 环境探测失败的提示、连续成功自动启用、退避重试见 `lib/env-probe.js`；环境探测结果不跨机器迁移。

## 升级后检查

DSH / 目标插件升级后，只看插件 `active` 与 engines 兼容不够：

1. 逐项核对补丁/手改清单：housekeeper 自动补丁看 `GET /api/memory-archivist/status` 的 `patches` 字段（`versionState` / `status`）；不在自动补丁里的手改文件查 `.bak*` 备份与文件内 marker 是否还在。
2. 关键功能真机点一遍：至少跑一次审批双端（桌面弹卡 + QQ 弹卡，桌面先答后 QQ 收到「审批卡已作废」通知）；不能用「插件 active」代替功能验收。
3. 审批双端同步（`approval-sync`）由 `dsh-housekeeper` 负责复核；guard 更新时无需再检查该 hook。

## 验收

发布包随包附带回归夹具 `tests/fixtures/`（自动闭环的回归 gate 运行时需要）；开发仓入口是 `npm test` 和 `node tests/fixtures/runner.mjs`。固定回归集覆盖 18 危险 / 17 正常 / 3 shadow 用例，全自动闭环还需固定集与历史回放覆盖。安装后重启 DSH，卡片页（右下角 🛡️）和 `guard_status` 工具可用即安装成功。
