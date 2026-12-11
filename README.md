# dsh-agent-guard

> npm 包名、DSH 插件登记名（`cordis.patch.yml` 的 `id`）与 profile 安装目录名统一为 `dsh-agent-guard`（**三处必须一致**：Loader 按登记名找包，包名对不上会静默跳过整个 client 插件）。

DeepSeek Harness 的 Agent 安全护栏：**L1 工具调用前硬拦 + 账本 + L2 收尾自检 + L3 错题提醒 + L4 规则自动生长 + 审批双端 + 桌面卡片页**。

## 做什么

- **L1 工具调用前检查（G1–G13）**：凭据泄露、危险删除、保护路径写改、重启、路径越界等。硬闸（G1/G12/G13）硬编码、不依赖配置文件；warn 类规则走规则引擎。
- **账本**：每次工具调用记一条 append-only 事件（`ledger/*.events.jsonl`，2MB 轮转），不阻塞调用。
- **L2 收尾工具**：`task_brief`（开工卡：目标/改哪里/完成标准/大纲闸门/Top-K 错题）、`task_check`（收尾对账）、`task_close`（收尾卡：六项自检 + 错误登记 + 反思）、`guard_status`（卡片页数据）。
- **L3 错题本**：四态 `suspected / confirmed / corrected / archived`，权重 `W = S × R × T`，按 Top-K 挑最危险的错题在开工/收尾时提醒；改正后连续成功 2 次（或 30 天无复发）自动归档，不再占榜。
- **L4 规则自动生长**：复盘结论 → 草稿（`rules.l4.json`）→ 观察 3 天 → 转正成 warn 正则；可回放、可回滚。
- **G6 目标级快照**：改/删保护路径前先快照目标，保留最近 20 份 + 200MB 封顶；恢复入口 `rescue/restore-target.mjs`。
- **审批双端 hook**：`approval-sync.js` 包装 DSH 的 `approval` / `typertGateway` 服务（方案 2 核心补丁），配合 QQ 插件实现「桌面先批 → QQ 收起；QQ 先批 → 桌面卡取消」。
- **卡片页**：GUI 右下角 🛡️ → `GET /api/dsh-agent-guard/report`（拦截/告警/失败/L4/错题榜）+ 护栏总开关。

## 要求

- **DSH ≥ 44.7.0**（用到 `tools.guard`、`systemPrompt`、`webServer`、`approval` 服务）。
- QQ 相关功能（重启通知、桌面/QQ 双端审批）是**可选**的：需要 `dsh-qqbot` 插件和 QQ 凭据；openId 从环境变量 `DSH_AGENT_GUARD_QQ_OPENID`、`~/.dsh-agent-guard/guard.json` 的 `qqOpenId`，或卡片页（🛡️ → 「QQ 通知 openid」输入框 / 「从最近私聊识别」）配置，未配置时静默跳过。
- **QQ 功能只支持官方 QQ 机器人**：openid 必须是官方 QQ bot 平台下发的私聊 openid；不支持个人 QQ 号、NTQQ 协议端（NapCat 等）或第三方协议下发的 openid。
- 本插件不写死任何机器路径或账号：数据都在 `~/.dsh-agent-guard/`（`os.homedir()` 推导），换机器拷贝这个目录即可带走账本/错题本/规则。开工快照脚本按 `$DSH_HOME/rescue/snapshot.mjs` 探测，不存在则跳过（只记 guard.log）；独立检查 agent 的工作目录自动探测（有 QQ 工作区用它，否则用 DSH 主目录）。
- QQ 通知：openid 优先取环境变量 `DSH_AGENT_GUARD_QQ_OPENID`，其次 `~/.dsh-agent-guard/guard.json` 的 `qqOpenId`；发送凭据默认读 `$DSH_HOME/profiles/desktop/cordis.patch.yml`（**desktop profile 假设**），profile 名不同时用 `DSH_AGENT_GUARD_QQ_PATCH` 指向实际补丁文件。没配置 openid 时静默跳过通知，不报错。

### 依赖边界（不依赖管家）

- **本插件自身没有任何审批交互**：规则只有「直接拦」「告警记账」两种，不会弹授权卡让人点允许/拒绝。
- **不依赖 dsh-housekeeper**：13 条规则、硬闸、账本、环境速查、L4、卡片页在没装管家时照常工作；只是没有 `restart_dsh` 工具时不会有重启相关的「G7 重启检测」和「重启 QQ 通知」。
- QQ 通知是可选能力，需要 `dsh-qqbot` 插件 + 官方 QQ bot 的私聊 openid；不装 QQ 插件不影响护栏本体。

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
| `guard.json` | 总开关 `{"enabled": true}`，改完即时生效（也可在卡片页点「开启/关闭」） |
| `rules.json` | warn 规则判据（G12 拦截对它的改删） |
| `rules.l4.json` | L4 草稿与转正规则（观察期 3 天） |
| `ledger/<sessionId>.events.jsonl` | 工具调用账本 |
| `mistakes.json` | 错题本 v3.1（四态，含归档） |
| `environment.json` | 环境快照 |
| `restore/` | G6 目标快照（最多 20 份 + 200MB） |
| `report.md` | 最新护栏报告 |

### 错题本生命周期（v3.1）

- `suspected`：自检发现但无硬证据，不计权重。
- `confirmed`：有硬证据（失败调用、回读失败、版本不对等），进权重榜与开工提醒。
- `corrected`：同类任务自动验证通过一次，权重降 40%，仍在榜上观察。
- `archived`：改正后连续成功 2 次（successStreak ≥ 3），或 30 天无复发 → 移出权重榜与错题统计，不再提醒；若再次犯错会从 confirmed 重新开始。
- 卸载时 `~/.dsh-agent-guard/` 整个目录随 `scripts/uninstall-cleanup.mjs --yes` 删除，错题本与归档记录一并清除。

## 验收

发布包不含测试脚本；开发仓里的回归入口是 `_guard_verify.mjs`（71 项：A 26 例 + B 10 例 + G/H/I/J 21 项 + C 并发 20 / D 崩溃恢复 / E 快照 / F 硬闸 / K 性能 14 项）。

安装后冒烟验证：

```powershell
node -e "import('dsh-agent-guard').then(m => console.log(Object.keys(m)))"
```

重启 DSH 后卡片页（右下角 🛡️）和 `guard_status` 工具可用即安装成功。

## 已知限制

- 只拦 DSH 工具调用；`pwsh` 子进程内部的危险动作靠命令模式识别，可绕（见方案第八节「绕行提醒」）。
- 桌面会话的审批只在桌面 UI 显示；QQ 会话双端可见。
- 「QQ 先批 → 桌面卡自动关闭」由 guard 的 `approval-sync` 核心 hook 实现，依赖 DSH 44.7.0 的内部接口（`typertGateway.pendingRemoteEvents` / `cancelRemoteEvent`），DSH 升级需复核。
- QQ 插件 `approval-channel.js` 可能有手改补丁（`parkTwoWay` + `deliveryAddress` 兜底，**不是本插件自动打的**），插件升级会覆盖，备份在 QQ 工作区 `_qqbot_approval-channel.bak*.js`（卸载脚本按通配查找，不依赖固定日期文件名）。

## 卸载与清理

本插件没有卸载钩子（`link:` 本地安装也不会触发），卸载需手动两步；自带清理脚本 `scripts/uninstall-cleanup.mjs`（自动探测 profile 目录：优先 `DSH_PROFILE_DIR`，否则找带 `cordis.patch.yml` 的 profile，profile 名不是 desktop 也能用）：

```powershell
# 预览：只列会清什么，不删任何东西
# <插件目录> = dsh-agent-guard 的安装位置（junction 安装是 $DSH_HOME\plugins\dsh-agent-guard，
#              npm 安装是 node_modules\dsh-agent-guard）
node <插件目录>\scripts\uninstall-cleanup.mjs

# 执行：删数据目录 ~/.dsh-agent-guard，打印剩余手动步骤
node <插件目录>\scripts\uninstall-cleanup.mjs --yes

# 若当初给 QQ 插件打过双端审批补丁，加 --restore-qqbot 自动用备份恢复
node <插件目录>\scripts\uninstall-cleanup.mjs --yes --restore-qqbot

# 只恢复 QQ 补丁、保留数据（账本/错题本还想留）：
node <插件目录>\scripts\uninstall-cleanup.mjs --yes --restore-qqbot --keep-data
```

清理顺序建议：`npm remove dsh-agent-guard` → 删插件源码目录 → 跑清理脚本 → 重启 DSH。
脚本不碰 profile 登记和源码目录（那两步会打印命令），也不删除任何用户记忆/会话数据。
