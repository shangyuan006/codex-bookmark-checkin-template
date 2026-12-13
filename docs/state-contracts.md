# 跨进程状态文件契约

[返回首页](../README.md) · [运行与恢复](operations.md)

本清单记录当前主流程的状态边界。它不改变现有文件格式，也不把职责不同的文件合并为一个可被任意进程覆盖的状态文件。以下路径均相对项目根目录；其中的账号、站点、进程和会话信息仅保存在本机。

## 共同行为

- 签到成功必须携带当前目标、账号、动作和签到周期对应的完成证据。登录成功、验证通过、点击完成和关窗均不等于签到成功。
- 写入使用各模块现有的原子替换及锁。文件格式损坏时不把未知状态重置为“未提交”。
- `run.lock` 使用 PID、进程启动时间和随机 nonce 识别所有者，不能只凭 PID 或修改时间回收。
- 人工会话使用 `sessionId` 或 `launchMarker`，关窗信号和接续结果必须匹配该身份。旧窗口或旧信号不能操作新会话。
- 原生 OAuth 的 `tmp/agentrouter-native-state.json` 也属于活动会话。最终状态、代码发布和回滚均检查它；记录存在或损坏时保留待处理状态，不自动删除来解除限制。
- 时间有效性由消费者按当前运行日或 `checkin-cycle.mjs` 的站点周期校验，不能统一改为文件年龄或本机午夜。
- 未列出显式版本字段的文件保持现有读写格式；未来迁移必须先增加兼容读入与故障恢复测试。

当天单站或局部补充报告不会替换全量日报。`status:final` 只读扫描当天最终补充报告，校验范围、完成时间以及站点、账号、动作和周期绑定后补充完成计数；跨日、未来、重复身份和越界链接均不采纳。补充报告不能单独使全量日报变成已完成，也不覆盖已有权威完成证据。

人工接续进度中的 `reportPublication` 仅保存报告比较哈希和时间。每次观察仍保存当前结果；普通按钮状态需稳定 15 秒，且距上次报告至少一分钟才发布。提交响应、验证阶段、登录和完成变化立即发布。该字段不参与签到决策或提交保护。

## 提交、结果与计划

原生签到表单的提交前读取必须始终对应原始文档。同一网址的页面刷新也返回 `daily_form_page_changed`，不接纳新表单或重新点击；真正提交引发的导航则继续读取结果页的明确完成证据。GLaDOS 奖励账号在观察或提交前复核时变化，保留 `login_required` 和 `reward_account_changed`，不被等待超时或旧请求错误覆盖，也不为新账号预留签到提交。

健康检查入口在配置 JSON 无法读取、解析或根结构不是对象时，仍输出 `config_unreadable` 报告并退出 2，标明 `configReadable` 和 `runtimeConfigValid` 失败，跳过依赖配置的检查，不输出原始配置或异常。正常执行入口仍严格拒绝损坏配置。

| 文件 | 写入 / 读取 | 格式、协调与生命周期 |
| --- | --- | --- |
| `tmp/run.lock` 及 `.guard` | `run-lock.mjs` / 主执行、独立复核和发布入口 | `version: 1`；排他创建，所有者匹配后释放。进程身份已失效才回收；不完整记录保留启动宽限期。`cleanupRequired: true` 表示浏览器退出未确认，禁止自动回收，须由限定项目范围的浏览器清理确认退出后解除。 |
| `data/submission-journal.json` | `submission-guard.mjs` / 页面、接口、顺序动作与复核模块 | `version: 1`；独立 `.lock`，原子写入。状态为 `intent`、`uncertain`、`confirmed`、`rejected`。记录动作、周期、账号及会话绑定；未确认记录不按天删除，恢复须满足明确的证据和次数限制。 |
| `logs/<run>/progress.json`、`result.json`、`logs/latest.json` | `index.mjs`、`logger.mjs` 及结果合并入口 / 续跑、状态看板、健康检查 | 主运行或专门恢复流程写入，带运行标识、计划和目标结果。进度与最终报告分开；最新报告是当前视图，不能代替提交日志。历史运行目录按 `logRetentionDays` 清理。 |
| `data/last-valid-bookmark-plan.json` | `bookmarks.mjs` / `current-plan.mjs`、主执行和最终状态检查 | 上次有效书签计划；书签来源失败时仅按既有恢复规则使用，不等于获得访问新站点的许可。有效计划重新读取后更新。 |
| `data/site-state.json` | `site-state.mjs` / 主执行和诊断 | `version: 1`；主运行更新站点成功、失败与重试线索。历史成功不能绕过当前周期核验。 |
| `data/reauth-checkin-state.json`、`data/agentrouter-<accountKey>-state.json` | `reauth-checkin.mjs` / OAuth、分账号复核 | 当前写入 `version: 2`，兼容旧记录。按账号和日期保存退出、重新登录及奖励核验阶段；旧日期或仅登录成功不能判定今日奖励到账。 |
| `data/qa-cache.json` | 问答缓存模块 / 问答适配器 | 本地答案缓存，不是签到证据。不能把它合并进跨站点提交记录。 |
| `data/code-integrity.json` | `runtime-integrity.mjs` / 预检与发布检查 | `schemaVersion: 1`；保存代码指纹及版本信息。仅在审阅和验收后显式更新，不在发现差异时自动接受。 |
| 提交日志同目录的 `daily-form-recovery.json` | `daily-form-recovery.mjs` / 原生表单执行 | `version: 1`；独立 `.lock`，在 GET 前原子保存目标、账号、动作和周期的哈希及 `at`，每周期最多一次。最多 1024 条，清理超过 30 天的记录；有效记录占满时拒绝新增，损坏、重复键或超限均拒绝恢复。失败也消耗次数；不保存表单值，不解除提交隔离，不作为完成证据。只读复核和观察进程不触发恢复。 |
| 提交日志同目录的 `verification-load-recovery.json` | `verification-load-recovery.mjs` / 验证加载失败恢复 | `version: 1`；独立 `.lock`，原子保存目标、账号、动作、周期、Profile、账号指纹及页面路径的哈希和 `at`。最多 2048 条，清理超过 30 天的记录；容量不足、损坏、重复键或超限时拒绝恢复。预留后失败仍消耗次数，不能解除提交隔离。 |
| 提交日志同目录的 `verification-session-recovery.json` | `verification-session-recovery.mjs` / 显式原生会话 GET 准备 | `version: 1`；保存目标、账号、动作、周期、Profile 和账号指纹的哈希，以及 `reservedAt`、`documentStartedAt`。锁顺序固定为提交日志 `.lock` 后预算 `.lock`，锁内复核当前目标同周期日志并预留，不执行页面或网络读取。无关目标日志变化不影响准备；当前目标变化、锁竞争、损坏或重复键拒绝恢复。最多 2048 条，清理超过 30 天的记录，有效记录占满时拒绝新增。失败仍消耗次数，不清除意图，不点击，不确认签到。 |

提交日志可选 `nativeChallenge` 保持旧记录兼容，包含 `version: 1`、`ruleKey`、`documentStartedAt`，以及点击预留时间 `clickReservedAt` 或尝试结束时间 `endedAt` 和固定 `outcome`。显式执行只可接续原文档已绑定但未消耗的一次 CF 点击；预留和结束均使用提交日志锁。一次实际点击、明确失败或超时后，同目标、账号、动作和周期的新意图也不能重用次数。旧未绑定记录不补绑为可点击，日志损坏时继续拒绝动作；这些字段不确认签到，也不解除提交保护。

精确验证拒绝后的提交重试也检查 `nativeChallenge` 次数。额度已消耗时保留原意图，禁止创建无法继续自动验证的新提交；执行端先检查，提交日志锁内再次检查。`challenge_budget_exhausted` 仅解释转人工原因，不释放提交保护。

## 人工会话与接续

`Get-ManualHandoffStatus.ps1` 的 `unavailableDiagnostics` 按目标返回固定原因和提示。扩展禁用、开发者模式关闭、回报缺失或过期、页面缺失或重复均不能标为 `window_closed`。只有已记录关闭或确知对应浏览器进程退出时，`requestState` 才使用 `window_closed`；其他不可观测状态使用 `observation_unavailable`，仍禁止发起未确认页面的人工请求。原生登录窗口打开后先等待一次会话绑定的扩展回报；失败仅给出原因并保留窗口，不修改浏览器设置。

| 文件 | 写入 / 读取 | 格式、协调与生命周期 |
| --- | --- | --- |
| `tmp/manual-handoff.json` | `attention-urls.mjs` 和人工结果同步 / 打开窗口、调度器 | `schemaVersion: 1`；待处理队列含来源运行和目标。按最新结果消除已完成项；不因窗口启动失败清空待处理项。 |
| `tmp/manual-handoff-launch.json` | `ManualVerification.ps1` / 打开窗口与调度器 | `schemaVersion: 1`；启动租约含 `launchId`、PID 和启动时间。运行 Mutex 协调启动，只有匹配启动身份才移除。 |
| `tmp/manual-handoff-launch-outcome.json` | `ManualVerification.ps1` / 人工状态查询 | `schemaVersion: 1`；固定状态 `window_ready`、`retrying`、`failed`。记录启动尝试及安全错误码，后续尝试更新。 |
| `tmp/manual-session.json` | 项目浏览器启动器、`live-checkin-session.mjs` / 关闭、恢复与调度器 | 多模式兼容；同页会话当前为 `schemaVersion: 3`。运行 Mutex 和会话身份共同约束；必须确认窗口存在，不能只凭此文件要求用户操作。关闭保存和复核安排后才清理。 |
| `tmp/passive-targets/<targetId>.json` | `passive-target-registry.mjs`，由日历、排名、奖励及会话只读探测调用 / `manual-target-presence.mjs` | `version: 1`；每个 CDP target 独立原子写入，无共享更新锁。创建后、导航前核对当前人工会话标记、调试端口、原标签和后台标签 ID、相同浏览器上下文及实时 inventory。登记最长有效 60 秒；只有当前会话、原标签和探测标签均匹配时才从人工计数排除。关闭后删除本标签记录；崩溃遗留、过期、损坏、跨会话或原标签丢失时不排除。无登记能力不妨碍只读探测，也不会把未知页面隐藏。 |
| `tmp/close-manual-session.signal` | `Close-ManualLogin.ps1` / 同页会话进程 | 关闭命令绑定 `sessionId`，不匹配的命令不作用于新会话。不是签到完成证据。 |
| `tmp/manual-continuation-progress.json` | `manual-native-continuation.mjs` / 关闭与接续调用方 | 原子写入 `identity` 和过滤后的 `results`，身份绑定 `launchMarker`。报告变化比较使用同样的过滤结果，包含子动作；合法的 `existing_intent` 等点击状态保留，过滤掉的字段不触发新报告。同一周期的 `sessionDiagnostics` 记录固定事件，保留最初 8 条与最近 56 条；每轮请求数独立记录，不跨轮相加。`calendarProbe` 只限制后台重复查询频率，不作为签到证据或重试许可。只有同一会话的结果可接续，不凭旧进度重试动作。 |
| `tmp/manual-verification.json` | 关窗、同页会话与人工复核 / `Run-Checkin.ps1`、`manual-verification-guard.mjs` | `schemaVersion: 1`；保存 `pending_verification`、来源运行、目标和权威证据要求。消费范围必须对应待复核目标，不能直接启动绕过收尾。 |
| `tmp/manual-session-history.json` | `manual-session-lifecycle.mjs` / 人工状态查询 | `schemaVersion: 1`；独立 `.lock`，原子写入，按会话身份去重，最多保留 24 条。区分已完成、仅处理完、外部关闭和用户放弃。 |
| `tmp/manual-abandon.json` | `ManualAbandonment.ps1` / 主执行、调度、最终状态 | `schemaVersion: 1`；仅匹配当天日期和目标。今天放弃不改永久站点规则，也不沿用到下一天。 |

## OAuth、预热与调度

| 文件 | 写入 / 读取 | 格式、协调与生命周期 |
| --- | --- | --- |
| `tmp/agentrouter-manual-state.json` | `Open-AgentRouterLogin.ps1`、原生恢复入口 / 关闭、完成与调度 | 账号专用会话记录，绑定配置目录与进程身份；关闭后保存状态并安排奖励复核。不能由另一个账号窗口代替。 |
| `tmp/agentrouter-linuxdo-provider-state.json`、`agentrouter-linuxdo-provider-probe.json` | LinuxDO 登录阶段脚本 / OAuth 续接与诊断 | 分别保存提供方阶段和过滤后的探测结果。登录态探测与奖励核验分开；完成、失效或重建阶段时按原流程清理。 |
| `tmp/agentrouter-native-state.json` | `Invoke-AgentRouterNativeRecovery.ps1` / 原生窗口恢复与关闭 | `schemaVersion: 1`；原生恢复的临时所有权记录。启动、关闭和恢复前核对唯一实际主进程的 Profile、启动标记、本机调试地址与端口及启动时间。可选 `launchProcessStartedAt` 保留最初启动参考，重绑只更新 `pid` 和 `processStartedAt`；旧格式从原 `processStartedAt` 取得参考。两次进程枚举一致且启动时间相差不超过 5 秒才接受主进程接替，不匹配时保留记录。存在旧记录时先恢复，禁止再开同配置窗口。 |
| `tmp/agentrouter-verification-<accountKey>.json` | `AgentRouterVerificationQueue.ps1` / 完成登录、定向复核和最终状态 | `schemaVersion: 1`；按账号排队，只消费对应账号的请求；普通人工会话或运行占用时保留请求等待。 |
| `tmp/native-waf-preflight.json` | `Prepare-NativeWafSession.ps1`、`NativePreflightCheckpoint.ps1` / 主执行 | 原子检查点保留原始观测时间。完成证据按当天或站点周期复用；失败阻塞还必须绑定本次 `preflightAttemptId`，不跨尝试沿用。 |
| `data/scheduler-state.json`、`scheduler-heartbeat.json` | `Start-UserScheduler.ps1`、安装与守护脚本 / 健康检查 | 调度 Mutex 保证单实例，心跳与上次运行状态分开。暂停、任务禁用、心跳过期和业务未完成分别诊断；代码更新不自动启用调度。 |
| `data/notification-outbox/*.json`、`quarantine/` | `Submit-UnifiedCheckinReport.ps1` / `Invoke-CheckinNotificationOutbox.ps1` | 事件键去重，独立 outbox Mutex。失败保留重试，损坏条目隔离；已处理条目按 `outboxRetentionDays` 清理，默认 30 天。 |

本地配置的 `schedulerExpectedState` 声明 `active`（默认）或 `paused`，不操作调度。健康检查以 `schedulerPauseConfirmed` 区分主动暂停与异常停止；暂停确认仍要求任务、启动入口及进程查询可用。查询失败返回 `null` 检查项、`unavailableChecks` 和固定告警，保留其余结果，不把未知状态当作正常停用。

`outputs/` 中的看板与书签比较文件是派生产物，不作为提交授权来源。浏览器 Profile 和 OS 加密凭据由各自的存储机制维护，不属于可随意清理的 JSON 缓存。

## 提交观察与配置生成记录

`data/submission-journal.json` 只折叠相邻且状态、证据来源、诊断摘要相同的 `read_only_unconfirmed` 观察。折叠项用 `firstAt` 保存首次时间、`at` 保存末次时间，`observations` 保存正整数次数。状态变化、恢复动作和确认事件保持原顺序，未确认提交仍为 `uncertain`。观察仍更新末次时间；这项优化控制历史增长，不取消提交隔离，也不归档或删除旧提交。

验证诊断折叠只在比较副本中忽略观察开始时间、首次组件耗时、事件和错误的相对时间，以及点击诊断的纯等待时长。原始代表记录的计时字段保留；提供方、阶段、错误码、错误阶段、尝试编号、请求次数和布尔状态变化均单独保存。每次观察仍立即持久化末次时间和次数，不采用延迟落盘。

`config/config.generated.local.json` 由成功的配置生成流程写入，使用 `schemaVersion: 1`。它只保存生成时间、是否跟踪标准输入、是否启用公共规则和输入/运行配置哈希，不保存配置值；该文件受 Git 忽略。生成器记录实际读取的源对象，避免并发编辑被误记为已同步。健康检查和预检只读比对，返回 `matching`、`drift`、`untracked` 或 `unreadable`。旧配置缺少记录时为 `untracked`，检查不会自行建立基线或改写配置。使用自定义问卷路径的生成结果也标记为 `untracked`。

## 临时文件清理边界

`temporary-file-cleanup.mjs` 只清理项目 `tmp` 顶层文件：登记过的状态文件名所产生的 `名称.json.PID[.UUID].tmp` 必须超过 24 小时；`checkin-`、`checkin-test-` 或 `checkin-diagnostic-` 开头、带 PID 的 `.log` 必须超过 `logRetentionDays`。两类文件都要求对应进程明确退出，并在删除前复核文件身份和目录。当前进程、未知进程、无 PID 文件、链接、子目录及所有正式状态、锁、guard、signal 均保留，不递归删除。

## 后续变更要求

原生验证点击的 `verification.click` 可保存本轮序号、开始时间和固定就绪字段：文档加载、控件可见可用、稳定时长、点击前复核、命中检查及变化次数。每日表单使用同样过滤后的 `formDiagnostics.challengeClick`。`verification.errorObservations` 只保存公开错误码、相对时间、控制台来源和点击前后阶段；`association: temporal_only` 仅表示时间关联，不证明错误来自该次点击或对应 iframe。未关联的错误使用 `unassociated`。人工会话历史保留这些过滤后的记录，重复观察同一条记录不重复追加。禁止写入坐标、DOM 标识、页面正文、控制台原文、框架网址或验证响应；这些字段均不能解除提交保护。

`verification.postClick` 使用相同的本轮点击序号，保存固定结果类别、最后观察到的面板阶段、验证响应或通过面板是否曾出现，以及点击之后新增的签到请求和响应次数。这里的“之后”仅为时间关系，不证明验证码回调因果。提交日志及人工会话历史仅保留过滤后的布尔值、枚举和次数；通过面板、响应就绪或后续请求均不是签到回执，也不释放未确认提交。过期面板使用 `expired`，不与失败或成功合并。

新增状态文件须补充写入者、读取者、身份绑定、锁、版本、失败恢复和清理规则。新增“已完成”分支必须测试过期、跨账号、跨日和损坏输入。合并状态文件前先证明所有读写进程的所有权和恢复语义一致，不为减少文件数量移除提交保护。

当前仍有旧格式及不带独立版本字段的状态文件，也没有统一替换所有清理策略。本轮建立契约索引，后续迁移逐项补测试。`modules:check` 的动态引用数量是静态分析限制的线索，不能为了降低数字把配置路径硬编码。
