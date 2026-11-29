# 本机安全、配置与 OCR

[返回首页](../README.md) · [运行与恢复](operations.md) · [状态文件契约](state-contracts.md)

## 私有目录与路径边界

`data/`、`logs/`、`tmp/` 和 `outputs/` 是本机运行数据，不进入公开导出。浏览器会话目录必须是项目 `data/` 的严格子目录；`data` 本身、`data-backup`、目录逃逸以及祖先目录中的符号链接或 Windows junction 都会被拒绝。所选日常浏览器的源目录只用于读取，不由权限修复脚本修改。

`scripts/PrivateRuntimePaths.ps1` 统一检查主会话、Agent Router 分账号会话和原生预热会话的路径。`scripts/Initialize-BrowserProfile.ps1` 在修改权限或备份旧会话前先检查源文件、目标路径、覆盖选项和浏览器可执行文件。

只读检查使用：

```powershell
pwsh -NoProfile -File scripts/Test-Environment.ps1
pwsh -NoProfile -File scripts/Test-CheckinHealth.ps1
```

明确授权修复权限后运行：

```powershell
pwsh -NoProfile -File scripts/Set-PrivateRuntimePermissions.ps1
```

修复会先验证全部目标及其内部文件、子目录，拒绝任何 reparse point，再对固定运行目录和已存在的隔离会话目录设置 DACL，仅为当前用户与 SYSTEM 保留可继承的完全控制权限。子项中独立保护或显式设置的旧权限会改为继承受限父目录；健康检查也逐项检查实际权限。支持 PowerShell 7 和 Windows PowerShell 5。它不修改文件所有者或审计策略，不修复项目以外的目录。健康检查只输出目录类别和错误代码，不输出用户 SID 或内部文件名。

权限保护不能代替 Git 忽略、公开导出扫描或用户自己的备份管理。提交和导出仍须执行 `scripts/Scan-PublicSafety.ps1`。

## 配置契约

`shared/config-schema.json` 定义配置顶层字段、主要类型、数值范围、时间与 URL 格式。`src/runtime-config.mjs` 实现本项目所用的 Schema 子集，不是通用 JSON Schema 引擎；站点规则的具体动作约束继续由对应适配器校验。

- 新配置生成与本地覆盖规则使用严格模式，未知字段、非法类型和越界数值会阻止生成。
- 现有运行配置允许未知字段并给出字段名警告，保留旧配置兼容；错误类型、危险对象键和隔离会话路径越界仍直接拒绝。
- `configSchemaVersion` 当前仅支持 `1`，旧配置可以省略。未来不兼容变更必须增加显式迁移，不静默覆盖用户配置。
- 加载器不重新合并默认值，不写回私有配置；主会话、分账号和预热会话的相对路径统一按项目根目录转为绝对路径，派生运行时提交日志路径，并冻结返回对象。浏览器启动入口对仍直接读取配置的独立工具使用相同解析规则。
- 配置问题只输出字段名和错误类别，不输出账号、URL 值或凭据。

只读严格检查：

```powershell
node src/runtime-config.mjs --strict
```

主执行入口、原生页面检查、人工同页接续、受保护解锁、预检与健康检查已经接入。其他独立工具逐步迁移，不能假定所有配置读取点已经统一。

## OCR 模型和进程

`sharp`、`tesseract.js` 与 Playwright Core 使用精确版本，部署使用锁文件和 `npm ci`。OCR 只读取项目根目录的本地 `eng.traineddata`，不在运行中隐式下载语言模型。模型清单位于 `shared/ocr-model.json`，记录分发来源、大小和 SHA-256；模型文件保持 Git 忽略。

只读检查：

```powershell
node src/ocr-runtime.mjs
```

缺失、损坏或不可读分别返回 `ocr_model_missing`、`ocr_model_invalid`、`ocr_model_unreadable`。需要 OCR 的任务据此进入待处理，不会用空白或低置信度结果提交。健康检查将 OCR 作为可选能力单列，缺模型不会被误报为所有站点不可运行；实际依赖它的站点仍需补齐模型或人工处理。

`src/ocr-runtime.mjs` 串行管理识别任务，`src/ocr-service.mjs` 在独立子进程内持有 Tesseract Worker。初始化、参数设置和每次识别各有 15 秒期限；整个验证码任务连同排队最多 120 秒。单站超时会取消该站的 OCR；活动任务被取消时终止其子进程并释放队列，取消排队任务不会终止其他站点的 Worker。取消后的旧调用不能操作后续任务的 Worker。连续任务复用 Worker，空闲 1 秒后释放。父进程断开时子进程退出。识别文字与图像仅在内存和本机 IPC 中传递，不加入诊断日志。

环境失败代码包括 `ocr_operation_timeout`、`ocr_task_timeout`、`ocr_task_cancelled` 和 `ocr_worker_failed`。已经存在待核验提交时，调用方仍须保留提交记录；OCR 失败不撤销既有提交，也不授权重复点击。

人工关窗后的只读复核使用与主流程相同的正常关窗兜底，确认项目浏览器退出后才释放任务锁。如果仍无法确认退出，`run.lock` 会保留 `cleanupRequired: true`，不能按死亡进程锁自动回收。运行 `scripts/Close-RecoveryBrowser.ps1` 确认该项目浏览器及原复核进程退出后，才解除清理锁；清理期间不派发其他账号任务。

受保护自动解锁使用 Windows 加密凭据，通过标准输入传递给辅助进程；参数引用和辅助进程超时退出均兼容 PowerShell 7 与 Windows PowerShell 5，不更改系统执行策略。

## 验证诊断与签到证据

阿里云验证与 Cloudflare 使用不同的提供方标记。阿里云控件只在配置限定的可见容器内读取阶段，保存 `absent`、`awaiting_trigger`、`awaiting_drag`、`checking`、`rejected`、`passed` 或 `visible_unknown`，以及次数和相对时间。控件文字、SDK 参数、令牌和响应正文不落盘。

`passed` 仅表示验证控件显示通过，不能证明签到完成，也不能解除提交保护。完成状态仍需当日页面或权威接口证据。当前没有启用经过真实站点成功验证的阿里云自动拖动能力；不能将它交给 Cloudflare 点击函数处理。

## 回归与变更范围

本轮将浏览器启动函数迁到 `src/automation-browser.mjs`，保留原导出兼容和启动行为。后续按职责继续拆分页面动作，不以强行压缩行数、改名测试或降低动态引用计数作为验收标准。

```powershell
npm test
npm run contract:check
npm run modules:check
pwsh -NoProfile -File scripts/Scan-PublicSafety.ps1
pwsh -NoProfile -File scripts/Invoke-NpmAuditWithRetry.ps1
$env:CHECKIN_BROWSER_FIXTURES = '1'
node --test tests/aliyun-verification.test.mjs tests/login-only-checkin.test.mjs tests/oauth-provider-readiness.test.mjs tests/session-persistence.test.mjs tests/page-daily-status.test.mjs
```

离线浏览器夹具使用临时会话和拦截页面，不使用真实账号。代码审阅和测试通过后才能记录本机完整性基线，再运行 `npm run integrity:check`。健康检查发现调度暂停、任务禁用或间隔不一致时应分别报告；修复代码不等于授权恢复调度。
