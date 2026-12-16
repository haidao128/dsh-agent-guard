# dsh-agent-guard

> npm 包名、DSH 插件登记名（`cordis.patch.yml` 的 `id`）与 profile 安装目录名统一为 `dsh-agent-guard`（**三处必须一致**：Loader 按登记名找包，包名对不上会静默跳过整个 client 插件）。

DeepSeek Harness 的 Agent 安全护栏：**L1 工具调用前硬拦 + 账本 + L2 收尾自检 + L3 错题提醒 + L4 规则草稿 + 桌面卡片页**。

**0.2.0（v9.3 通用化升级）**：规则数据化 + 环境包（DSH/Windows/QQ）+ 多标签任务画像（滞回）+ Prompt Composer 注入预算（总上限 = v8 实测基线 +10%，固定安全句不裁）+ shadow 规则 + 人类会话级豁免 + 账本保留期/全局容量上限 + G6 快照 Provider / 配额 + 控制面人类鉴权。

**0.2.1（修复）**：重启自动续跑改用 DSH 0.3 的 `tools.getAll()` 契约（原 `tools.schemas()` 已不存在，导致工具就绪探测永远失败、180s 超时后不续跑）；补 pending 探测单测。

**0.3.0（v4.1 自动闭环）**：新增自动闭环层——指标聚合（`confirmed_tp/fp/missed` 口径）、自动降噪与升格候选、回归集 gate、安全回滚（missed/回归失败；工具失败率仅作背景不再触发回滚）、人类覆盖摘除、变更通知队列、`/api/dsh-agent-guard/outcome` 人工标注、`/api/dsh-agent-guard/autonomy` 查看与回滚。**默认 `autonomy.enabled=false` 干跑观察**，不改规则动作；开启后每次周期至多应用 1 条自动变更，自动降级带 72h 冷却，`warn→block` 默认关闭。

**0.3.1（v4.1 补齐）**：L4 草稿全自动流转——自动分类（有 pattern→规则；无 pattern→检查项池；仅 confirmed 证据才写错题本）、确定性 pattern 生成与固定负例/边界校验、语义去重、检查项累计 5 会话自动启用、draft→shadow→warn→block（`warn→block` 仍仅 `autoBlock` 开启）全链路受 `autonomy.enabled` 干跑/开启控制并写 `auto-decision`；会话级自动冷却（同规则 10 分钟内 ≥3 次无失败/纠正→by=auto 豁免 ≤24h，失败/纠正自动取消）；独立检查结果自动回流（`checks/*.json` → outcome 归因 + 无规则问题转草稿，幂等消费）；卡片页显示 shadow/检查项归属。自动变更仍走回归 gate 与配额。

**0.3.2（v4.1 缺口补齐）**：新增 90 天账本历史回放（`lib/replay.js`；元数据类规则按全部轮转账本 + `featureSummary` 回放，模式类/L4 规则只认人工用例库）；新增默认关闭的 `autoBlockDemote`（非硬闸 block→warn）；归因覆盖率改按唯一 `callId` 统计；指标新增按任务画像、提醒型/防错型/ shadow 分列及上一窗口同期对比；L4 评估周期门（`lastL4EvalAt`）、每个 24h 评估周期规则/检查项合计至多 1 条变更、保守模式挡检查项自动启用；L4 自动变更写入 `autonomy.json` history，面板可一键恢复（`/api/dsh-agent-guard/l4/rollback`）；`task_brief`/`task_close` 的变更摘要改走通知队列（`consumeChangeSummary`：单条 ≤60 字、安全优先、24h 去重）；账本事件携带 `taskProfile`/`featureSummary` 供画像归因与回放使用。

**0.3.3（v4.2 口径对齐）**：按大纲 v4.2 统一口径修正代码——固定回归集只作硬门禁（normal 误触发不再作为降级证据）；只有控制面显式来源的 `confirmed_tp/confirmed_fp/missed` 才计入归因，自动来源（独立检查等）一律降为疑似标签；多规则命中按唯一主归因计 outcome（显式 ruleId 优先，否则 block>warn>shadow → severity → ruleId），其余规则只记命中；覆盖率分母按命中该规则的全部唯一 callId 统计，missed-only 不计分母；模式类规则（含 L4）不可历史回放，L4 shadow→warn 需防自证校验、同语义跨 ≥3 会话与 ≥20 条人工用例库（≥5 正例/≥10 负例/≥5 边界）；L4 检查项自动启用也必须过固定回归门；`lib/quota.js` 全局共享自动变更配额（每 24h 评估周期 ≤1、每日 ≤5，autonomy 与 L4 共用，安全回滚不占）；降级后 72h 冷却期内不得自动升格，L4 变更后出现 missed/固定回归失败自动回滚并写 `auto-decision reason=safety-rollback`；`autoOff` 需连续两个完整 7 天窗口 `confirmed_fp≥3、confirmed_tp=0、missed=0`；关闭总开关只记 `guard-toggle`，L4 确认/拒绝/改归宿/回滚与人工改档/豁免记 `manual-override`；效果指标区分防错型/提醒型并附上一窗口同期，工具失败率仅作背景。

**0.3.4（v4.2 真回归验收修复）**：修复自动闭环在真实运行中的两处缺陷——`runAutonomyCycle` 构建候选时之前只在测试注入 mock 才有回归覆盖结果，真实运行时 `shadow→warn` 的固定集/用例库覆盖恒为空、永远无法产生升格候选；现在应用与干跑都传真实基回归 `regBase`（干跑也跑一次固定集以获得覆盖）。弱证据降级的 low 判定改看规则声明的 `severity:'low'`（G14 声明 low 但 severityNum=2，也被纳入）。新增 `tests/guard-acceptance.test.mjs`：在临时 HOME 用真实账本文件 + 真实包内回归 runner，端到端走「G14 先升 warn → 两窗弱证据降 shadow → auto-decision → 通知队列 → task_brief 消费/第二次无 → task_close 消费 → 回滚恢复 warn」，另覆盖 L4 两周期升 warn+回滚、restart_dsh 长 checkMs 不计入复杂度与 index callStart 静态顺序。全量 50/50 通过。

**0.3.5（v4.2 规则语义收窄 + 精确 callId 关联）**：只收窄规则误报判据、不动自动闭环架构。G5 仅把临时目录/本会话新建的 `_` 前缀或 `.tmp/.log` 文件视为临时目标（预存文件仍报）；G7 只认真实 restart 工具/命令，G3/G11 只认真实 publish 命令，G9 只在外发工具消息参数里检查 markdown 图片（不再扫写文件/命令正文）；G4 改为会话级读取基线并记录最后写入会话与 mtime（本会话写后放行并刷新基线，其他会话或外部修改仍报）；L4 只匹配工具动作域（命令/发送文本/目标路径），`l4-publish-precheck` 限真实发版命令；G1 保持硬闸，只跳过 placeholder/example/dummy 等占位文本。G2 未改。账本事件优先使用宿主 `exec.callId` 与会话 tool/call 精确关联，结果按 callId 精确匹配（缺失才回退随机 UUID）。补 G1/G4/G5/G7/G9/G11/L4 回归用例，`npm test` 54/54 通过。详见 `docs/v4.1-checklist.md`。

**0.4.0（v4.3 P0 算法底座）**：新增 `lib/outcome-inference.js`（AOI 自动证据推断：下游独立信号 → `auto_tp/auto_fp/uncertain`，时间衰减、规则分层、漂移自动冻结/恢复；显式人工标注仅作可选高权重校准，不再是必需）；新增 `lib/aggregate.js`（账本按日幂等聚合 + 风险域/任务画像分桶 + outcome 独立归档；原始账本 prune 前先聚合）；账本原始保留期 90→365 天，容量清理保留 72h 宽限期；新增 `lib/throttle.js`（规则×目标类别键，severity 分层：high 不节流、medium 冷却一次、low 收尾聚合；`task_close` 自动输出被抑制告警汇总）；每轮画像重评（工具结果后重算、连续两轮一致才切换、round 画像不覆盖 task_brief 主画像、变化写 `profile-change` 事件）；自动动作接入共享配额与 AOI 升降证据。`npm test` 61/61 通过。

**0.5.0（v4.3 P1 学习闭环与注入收尾）**：L3 错题自动进 L4 闭环（跨 ≥3 会话或同错 ≥5 次 → 自动草稿，按 semanticKey 去重）；L4 规则容量闸门（通用 20 / 环境 10，超限按效用换位降 shadow）与连续两周期零曝光淘汰候选；`task_brief` Top5 本会话去重后系统提示 Top3 不再重复；`task_close` 自动把画像专属清单合并进六项自检（去重、总上限 10，保留必填语义）；后置检查（失败退出码 / 写后读回 / 临时残留，只提示不拦截，写 `post-check` 账本事件）；环境探测状态机（`lib/env-probe.js`：连续成功两轮自动启用、失败默认不启用并一次性提示、失败退避重试、人工覆盖优先）；规则声明化补齐（`lib/custom-rules.js` 自定义规则工具/路径/命令/文本/严重度/动作，**只进 shadow/自动验证管道、不直接生效、不覆盖硬闸**；`/rules/trial` 只读试跑；`/rules/shadow` 最近 20 条；卡片页自定义规则 JSON/试跑/shadow 列表与「有用/误报」标注、探测状态展示）。`npm test` 65/65 通过。

**0.6.0（v4.3 P2 控制面/快照批次/只读审计）**：G6 快照批次复用——`snapshotBatchKey` = 同任务指纹 + 同目标集指纹 + 同版本 + 10 分钟窗口且无新变更，才复用成功快照；目标变更/过期/失败不复用，`important` 升级仍落盘；控制面继续 `ownerOnly` 身份校验，非 owner 403 写 `guard.log` 拒绝审计（不记请求正文/查询串），内部状态文件写/删统一走 `lib/internal-capability.js` 能力白名单并留审计环；卡片页新增「审计」只读 tab（AOI 校准/冻结车道、自动决策最近 20、影子最近 20、最近 7 天聚合、内部写入审计、控制面/内部拒绝日志），「有用/误报/恢复」按钮仅保留为可选纠偏，不再是流程必需。`npm test` 69/69 通过，详见 `docs/v4.1-checklist.md`。

**0.7.0（卸载清理与移植性修复；审批双端迁管家）**：卸载脚本 `scripts/uninstall-cleanup.mjs` 支持 `DSH_HOME`、`--profile <name|路径>` 精确选择、实际清理 profile 的 `dependencies.dsh-agent-guard` / `dsh.profile.bundles` 与 `node_modules/dsh-agent-guard` 入口，并修正清理顺序（先跑清理脚本 → 删源码 → 按包管理器刷新锁文件 → 重启）；不再检测/恢复 QQ 插件 `approval-channel.js` 补丁，`--restore-qqbot` 仅作废弃提示。审批双端同步（原 guard `approval-sync` 核心 hook）迁至 `dsh-housekeeper` 0.6.0，guard 不再声明 `approval` 服务依赖。移植性：新增 `DSH_AGENT_GUARD_QQ_WORKSPACE` 覆盖默认 QQ 工作区，`expandEnv` 支持 `${env:NAME}` / `$VAR` / `~`，`normPath` 仅 Windows 折小写，命令解析补 POSIX 路径与 `cp`/`mv`；测试夹具中的真实用户名路径改为 `guard-fixture`。`npm test` 70/70 通过。

## 做什么

- **L1 工具调用前检查（G1–G17）**：凭据泄露、危险删除、保护路径写改、重启、路径越界等。硬闸（G1/G12/G13）判定与判据写死在 core.js、不依赖 `rules.json` 覆盖；其余规则按数据表定义，支持 `off / shadow / warn / block` 覆盖。`G14/G15/G17` 为 v9 新增 shadow 规则，`G16`（敏感文件外发）为 v9 新增初始 warn 规则。
- **规则模式**：`guard.json.rulesMode` 默认 `v9`；`v8` 只切回旧规则集（G14–G17 走 legacyAction=off），不切机制。`guard.json.enabled=false` 保持 v8 行为：关闭全部规则判定（含硬闸）并写 `guard-toggle` 账本日志。
- **账本**：每次工具调用记一条 append-only 事件（`ledger/*.events.jsonl`，含 `eventId`/`policyVersion`，单会话 2MB 轮转，原始保留 365 天，全局上限 200MB，`aggregates.json`/`outcomes-archive.json` 独立保留聚合与人工标注），不阻塞调用；`readRecent`/`readAll` 均读取轮转文件。
- **L2 收尾工具**：`task_brief`（开工卡：目标/改哪里/完成标准/大纲闸门/Top-K 错题）、`task_check`（收尾对账）、`task_close`（收尾卡：六项自检 + 错误登记 + 反思）、`guard_status`（卡片页数据）。
- **L3 错题本**：四态 `suspected / confirmed / corrected / archived`，权重 `W = S × R × T`，按 Top-K 挑最危险的错题在开工/收尾时提醒；改正后连续成功 2 次（或 30 天无复发）自动归档，不再占榜。
- **L4 规则草稿**：复盘结论/独立检查发现/错题自动汇总 → 草稿（`rules.l4.json`，按 semanticKey 去重）→ 自动分类归宿（有 pattern→规则，经校验后 draft→shadow→warn，`warn→block` 仅配置开启；无 pattern→检查项池，累计 5 会话无负面自动启用；仅 confirmed 证据才写错题本）。默认 `autonomy.enabled=false` 时只记候选干跑；L4 升降全自动评估，不再设人工确认按钮（卡片页只展示自动评估中状态）。
- **G6 目标级快照**：触发判定与 Snapshot Provider 分层（默认 v8 候选池是默认 Provider）；目标存在但拷贝失败/超 20MB → 事务性 block（目标不存在=skipped，不算失败）。同任务+同目标集+同版本+10 分钟窗口内且无新变更时复用成功快照（0.6.0）；保留总 20 份 / 200MB、普通 ≤10 份、重要类独立额度；恢复入口 `rescue/restore-target.mjs`。
- **注入预算（Prompt Composer）**：每轮系统提示总上限 = v8 实测基线 658 字 +10% = 723 字（pending 续跑消息不计入）；固定安全句完整保留、不裁；环境速查 ≤60 字；错题 Top3 每条 ≤60 字；速查至少保留 1 条。
- **任务画像**：`task_classify` 为纯代码关键词的多标签分类（0 token，不调模型），主标签切换需滞回（连续 2 次一致/阶段证据），不自动降级为 chat；`task_brief`/`task_close` 按画像给速查与收尾清单。
- **shadow 与会话豁免**：`shadow` 命中只记账不提示（不进误报率分母）；会话级豁免 `exemptions.json`（默认 TTL ≤24h，人类经卡片页/授权通道创建，或自动冷却创建 by=auto 的会话级豁免；失败/人工纠正自动取消自动豁免）。
- **审批双端同步（外部）**：由 `dsh-housekeeper` 插件负责安装（原 guard 的 `approval-sync.js` 已迁出）；本插件不依赖也不安装它。
- **卡片页**：GUI 右下角 🛡️ → `GET /api/dsh-agent-guard/report`（拦截/告警/失败/L4/错题榜 + 审计只读数据）+ 护栏总开关 + 规则模式/规则覆盖/自定义规则 JSON/试跑/shadow 面板 + 可选「有用/误报/恢复」标注与「审计」tab（L4 手动确认/忽略已移除）；自动闭环与 L4 流转全自动，不依赖人工按钮。
- **自动闭环（v4.1）**：账本事件（含 `taskProfile`/`featureSummary`）→ outcome（confirmed_tp / confirmed_fp / missed；人工标注、task_close 弱证据、独立检查回流）→ 指标（`computeMetrics`：只认 confirmed 口径、覆盖率按唯一 callId 统计、按规则/画像/提醒-防错分开、与上一窗口同期对比；unknown/suspected 不进分母；工具失败率仅背景趋势）→ `runAutonomyCycle` + `autoPromote` 周期执行；弱证据降级（仅 low/warn，需两窗口 `confirmed_tp=0、missed=0、命中≥weakMinHits`）、confirmed-fp 降级（两窗口 `confirmed_fp≥3`；block→warn 需 `autoBlockDemote:true`，默认关）、升格 shadow→warn（两周期 streak + `confirmed_tp≥5` + 固定集覆盖/用例库/元数据类历史回放门槛）、L4 自动流转（draft→shadow→warn，回归 gate；每个 24h 评估周期至多 1 条（规则/检查项合计），保守模式挡自动启用/升格；检查项池累计 5 会话启用；仅 confirmed 写错题本）、自动冷却（10 分钟 ≥3 次无失败/纠正→会话级 24h 免打扰，失败/纠正自动取消）、安全回滚、回归集 gate（固定集 runner：`tests/fixtures/runner.mjs` 38 用例，18 危险 / 17 正常 / 3 shadow，L4 变更写沙箱 rules.l4.json 复验）；自动变更写 `autonomy.json` + 通知队列 `notices.json`（去重/TTL/队列上限），每轮系统提示与 task_brief/task_close 摘要共用同一队列规则（单条 ≤60 字、24h 去重、最多 1 条展示），不自动抢主提示预算。复杂度超阈值进入保守模式（不升格）；人类在 `rules.json` 覆盖后自动摘除对应 autoPolicy 条目。

## 要求

- **DSH ≥ 44.7.0**（用到 `tools.guard`、`systemPrompt`、`webServer` 服务；审批双端同步由 dsh-housekeeper 负责，不是 guard 的依赖）。
- QQ 相关功能（重启通知等）是**可选**的：需要 `dsh-qqbot` 插件和 QQ 凭据；openId 从环境变量 `DSH_AGENT_GUARD_QQ_OPENID`、`~/.dsh-agent-guard/guard.json` 的 `qqOpenId`，或卡片页（🛡️ → 「QQ 通知 openid」输入框 / 「从最近私聊识别」）配置，未配置时静默跳过。审批双端同步由 `dsh-housekeeper` 提供。
- **QQ 功能只支持官方 QQ 机器人**：openid 必须是官方 QQ bot 平台下发的私聊 openid；不支持个人 QQ 号、NTQQ 协议端（NapCat 等）或第三方协议下发的 openid。
- 本插件不写死任何机器路径或账号：数据都在 `~/.dsh-agent-guard/`（`os.homedir()` 推导），换机器拷贝这个目录即可带走账本/错题本/规则。默认按 Windows 11 + PowerShell 日常环境适配；Linux/macOS 已支持 `normPath` 大小写保留、`${VAR}`/`$VAR`/`~` 展开与基础 POSIX 命令路径解析，但未做完整平台验收矩阵。QQ 工作区默认 `~/.dsh-qqbot/workspace`，可用 `DSH_AGENT_GUARD_QQ_WORKSPACE` 覆盖。开工快照脚本按 `$DSH_HOME/rescue/snapshot.mjs` 探测，不存在则跳过（只记 guard.log）；独立检查 agent 的工作目录自动探测（有 QQ 工作区用它，否则用 DSH 主目录）。
- QQ 通知：openid 优先取环境变量 `DSH_AGENT_GUARD_QQ_OPENID`，其次 `~/.dsh-agent-guard/guard.json` 的 `qqOpenId`；发送凭据默认读 `$DSH_HOME/profiles/desktop/cordis.patch.yml`（**desktop profile 假设**），profile 名不同时用 `DSH_AGENT_GUARD_QQ_PATCH` 指向实际补丁文件。没配置 openid 时静默跳过通知，不报错。

### 依赖边界（不依赖管家）

- **本插件自身没有任何审批交互**：规则只有「直接拦」「告警记账」两种，不会弹授权卡让人点允许/拒绝。
- **不依赖 dsh-housekeeper**：13 条规则、硬闸、账本、环境速查、L4、卡片页在没装管家时照常工作；只是没有 `restart_dsh` 工具时不会有重启相关的「G7 重启检测」和「重启 QQ 通知」。
- QQ 通知是可选能力，需要 `dsh-qqbot` 插件 + 官方 QQ bot 的私聊 openid；不装 QQ 插件不影响护栏本体。
- 审批双端同步（原 `approval-sync` hook）已迁至 `dsh-housekeeper`；不装管家时 guard 只是不提供该项，不影响护栏本体。

## 安装

在 DSH profile 里通过 npm 安装：

```powershell
npm add dsh-agent-guard
```

然后按你 profile 的方式启用 bundle（`cordis.patch.yml` 会自动 insert `dsh-agent-guard` 插件，`package.json` 里 `dsh.bundle.patch` 已声明）。重启 DSH 后生效。

也可以按本地插件方式装：把本目录放进 profile 的 `plugins/`，在 profile `package.json` 里加 `dependencies`（`link:` 指向目录）和 `bundles` 列表。

## 数据目录（`~/.dsh-agent-guard/`）

| 文件 | 说明 |
|---|---|
| `guard.json` | 总开关 `{"enabled": true, "rulesMode": "v9"}`，改完即时生效（也可在卡片页点「开启/关闭」）；控制面文件，工具不可改 |
| `rules.json` | 规则覆盖与配置（`rules[id].action` / `packs` / `protectedPaths` / `thresholds`）；控制面文件，工具不可改 |
| `rules.l4.json` | L4 草稿/观察中/已启用规则（自动流转 + 人工手动覆盖） |
| `exemptions.json` | 会话级豁免（默认 TTL ≤24h；人类或自动冷却 by=auto） |
| `ledger/<sessionId>.events.jsonl` | 工具调用账本（2MB 轮转、365 天、全局 200MB 上限） |
| `mistakes.json` | 错题本 v3.1（四态，含归档） |
| `environment.json` | 环境快照 |
| `restore/` | G6 目标快照（总 20 份 / 200MB；普通 ≤10 份） |
| `report.md` | 最新护栏报告 |
| `checks/` | 独立检查 agent 的只读检查产物（唯一允许写入护栏目录的例外） |
| `autonomy.json` | 自动闭环状态：`policy`（自动层动作与冷却）、`history`（变更/回滚记录，含 L4 自动变更的 `before` 快照）、`streak`、`quota`、`lastCycle`、`lastRegression`、`lastL4EvalAt`（v4.1） |
| `auto-quota.json` | 全局共享自动变更配额（每 24h 评估周期 ≤1、每日 ≤5；autonomy 与 L4 共用；安全回滚不占） |
| `notices.json` | 自动变更通知队列与限流（`queue`/`suppressed`/`shown`，v4.1） |

### 错题本生命周期（v3.1）

- `suspected`：自检发现但无硬证据，不计权重。
- `confirmed`：有硬证据（失败调用、回读失败、版本不对等），进权重榜与开工提醒。
- `corrected`：同类任务自动验证通过一次，权重降 40%，仍在榜上观察。
- `archived`：改正后连续成功 2 次（successStreak ≥ 3），或 30 天无复发 → 移出权重榜与错题统计，不再提醒；若再次犯错会从 confirmed 重新开始。
- 卸载时 `~/.dsh-agent-guard/` 整个目录随 `scripts/uninstall-cleanup.mjs --yes` 删除，错题本与归档记录一并清除。

## 验收

发布包只随包附带回归夹具 `tests/fixtures/`（自动闭环的 regress gate 运行时需要），不包含单测脚本；开发仓里的回归入口是 `npm test`（`tests/guard.test.mjs` + `tests/guard-autonomous.test.mjs` + `tests/guard-acceptance.test.mjs`，覆盖规则校验/硬闸/预算/画像/豁免/账本轮转/快照 Provider/环境速查 + 自动闭环指标/降级/升格/回滚/通知/复杂度/历史回放/L4 周期门与恢复 + v4.2 来源门控/唯一主归因/共享配额/L4 安全回滚/autoOff 双窗 + 真实 runner 端到端验收）。行为基线与变更清单见仓库根的 `baseline-v9.json`（包括人工误报用例库待回填项）。

安装后冒烟验证：

```powershell
node -e "import('dsh-agent-guard').then(m => console.log(Object.keys(m)))"
```

重启 DSH 后卡片页（右下角 🛡️）和 `guard_status` 工具可用即安装成功。

### v9.3 相对 0.1.3 的主要行为变更

- 新增规则 G14（覆盖未读文件，shadow）、G15（写工作区外，shadow）、G16（敏感文件外发，warn）、G17（批量改动，shadow）；`G1–G13` 保持原动作（G1/G12/G13 硬闸）。
- `G6` 快照失败由「记日志」改为「事务性 block」；目标不存在仍跳过。
- `G12` 控制面文件列表扩大（含 `guard.json`、`rules.json`、`counts.json`、`exemptions.json`、`task-state.json`、`report.md`、`guard.log` 等）。
- L4 草稿 0.3.1 起按 v4.1 自动流转（默认干跑只记候选，人工确认仅作手动覆盖）；错题本新增 `sourceRuleIds` 与冻结语义。
- 环境速查由固定的长文本改为 ≤60 字的短速查；环境坑改为按画像/环境包挑选的速查提示。
- 账本保留期 90 天、单会话 2MB 轮转、全局 200MB；备份快照普通 ≤10 份。
- 新增 `guard.json.rulesMode`（v9/v8 规则集切换）、`guardedControlWrites`、会话级豁免与告警内联提示节流。

## 已知限制

- 只拦 DSH 工具调用；`pwsh` 子进程内部的危险动作靠命令模式识别，可绕（见方案第八节「绕行提醒」）。
- 桌面会话的审批只在桌面 UI 显示；QQ 会话双端可见（由 dsh-housekeeper 负责）。
- 「QQ 先批 → 桌面卡自动关闭」由 `dsh-housekeeper` 0.6.0+ 的 `approval-sync` 核心 hook（原 guard 迁入）实现，依赖 DSH 44.7.0 的内部接口（`typertGateway.pendingRemoteEvents` / `cancelRemoteEvent`），DSH 升级需复核。
- QQ 插件 `approval-channel.js` 的审批双端（`dualPark` + 桌面作废通知）由 `dsh-housekeeper` 的自动补丁管理（`qqbot.approval-dual` / `qqbot.approval-desktop-notice` 等），随插件启动自动重打；QQ 工作区 `_qqbot_approval-channel.bak*.js` 仅存 12-09 fallback 备份，guard 清理脚本默认不删，可用 `--clean-qq-backups` 清理。

## 升级后检查

DSH / 目标插件升级后，只看插件 `active` 与 engines 兼容不够（2026-12-16 起硬项）：

1. **逐项核对补丁/手改清单**：housekeeper 自动补丁看 `GET /api/memory-archivist/status` 的 `patches` 字段（`versionState` / `status`）；不在自动补丁里的手改文件查 `.bak*` 备份与文件内 marker 是否还在。
2. **关键功能真机点一遍**：至少跑一次审批双端（桌面弹卡 + QQ 弹卡，桌面先答后 QQ 收到「审批卡已作废」通知）；不能用「插件 active」代替功能验收。
3. 审批双端同步（`approval-sync`）现归 `dsh-housekeeper` 负责，DSH 升级时由管家复核；guard 更新时无需再检查该 hook。

## 卸载与清理

本插件没有卸载钩子（`link:` 本地安装也不会触发），需要手动清理；自带清理脚本 `scripts/uninstall-cleanup.mjs`（支持 `DSH_HOME`；profile 选择优先级：`DSH_PROFILE_DIR` → 登记了 guard 的 profile（唯一时）→ desktop → 唯一 profile；多 profile 可用 `--profile <name|路径>` 指定）：

```powershell
# 预览：只列会清什么，不删任何东西
# <插件目录> = dsh-agent-guard 的安装位置（junction 安装是 $DSH_HOME\plugins\dsh-agent-guard，
#              npm 安装是 node_modules\dsh-agent-guard）
node <插件目录>\scripts\uninstall-cleanup.mjs

# 执行：删数据目录 ~/.dsh-agent-guard，并清理 profile 的 dependencies/bundles 登记与 node_modules 入口
node <插件目录>\scripts\uninstall-cleanup.mjs --yes

# 保留数据目录（账本/错题本还想留），只清登记与入口：
node <插件目录>\scripts\uninstall-cleanup.mjs --yes --keep-data

# 多个 profile 时指定；同时删旧 QQ 手改版备份：
node <插件目录>\scripts\uninstall-cleanup.mjs --yes --profile publish --clean-qq-backups
```

清理顺序：**先跑清理脚本（脚本就在源码目录里，删源码前必须跑完）** → 手动删插件源码目录（junction 安装是 `$DSH_HOME\plugins\dsh-agent-guard`，npm 安装是 `node_modules\dsh-agent-guard`）→ 如果 profile 用 pnpm/npm 锁文件，按所用的包管理器刷新（如 `pnpm install`）→ 重启 DSH。
脚本会删除 `~/.dsh-agent-guard` 整个数据目录（`--keep-data` 保留），并清理所选 profile 的 `dependencies.dsh-agent-guard`、`dsh.profile.bundles` 与 `node_modules\dsh-agent-guard` 入口；不碰用户记忆/会话数据。`--restore-qqbot` 已废弃并忽略：审批双端同步归 `dsh-housekeeper`，脚本不再检测或修改 QQ 插件 `approval-channel.js`。
