# Codex Bookmark Check-in

一个可由 Codex 部署的 Windows + Chrome/Edge 每日书签签到模板。它会先询问用户使用的浏览器、配置文件以及签到书签所在的上级文件夹和目标子文件夹，再在每次运行时重新读取这些目录，自动执行签到、登录恢复、验证码/问答处理、异常重试和结果汇总。项目不预设任何用户的文件夹名称。

公开仓库只保存通用引擎和站点适配器。账号、密码、Cookie、PIN、本机路径、签到结果、截图和通知密钥都只留在本机并被 Git 忽略。

## 推荐使用方式

1. 在 Windows 10/11 上准备 Chrome 或 Edge，以及 Codex。
2. 克隆本仓库并用 Codex 打开仓库目录。
3. 对 Codex 说：`按照 AGENTS.md，使用仓库内 deploy-bookmark-checkin 技能为我部署每日书签自动签到。`
4. Codex 会先运行不假设浏览器或文件夹名称的只读环境预检，并列出 Chrome/Edge 候选书签目录。存在环境缺项时，它会解释影响和可选补全方式。
5. 在读取签到目标前，Codex 会优先询问使用 Chrome 还是 Edge、哪个浏览器配置、哪个上级书签文件夹、哪些目标子文件夹；确认后才验证范围并继续其他问卷。不要在对话或配置文件中提供明文密码、Cookie、Token 或 PIN。
6. Codex 完成可见登录测试、逐站验收、异常恢复测试和隐藏调度安装后，才会宣布部署完成。

也可以先手动运行只读预检：

```powershell
pwsh -NoProfile -File .\scripts\Test-Environment.ps1
```

确认文件夹名称后，可再次验证所选范围：

```powershell
pwsh -NoProfile -File .\scripts\Test-Environment.ps1 `
  -Browser Edge `
  -ContainerFolderNames '你的上级文件夹' `
  -TargetFolderNames '目录一','目录二'
```

## 运行与维护

每次运行重新读取已确认范围内的书签，按站点和账号保存签到证据。自动处理未完成时进入保留原页的人工接续；只有页面或接口确认完成后才保存并关闭项目窗口。

- [完整运行与恢复说明](docs/operations.md)
- [本机安全、配置与 OCR](docs/runtime-maintenance.md)
- [跨进程状态文件契约](docs/state-contracts.md)
- [单机安全设计](docs/single-machine-safety.md)
- [站点规则与验证边界](skills/deploy-bookmark-checkin/references/site-adapters.md)

## 常用检查

```powershell
npm ci
npm test
npm run contract:check
npm run modules:check
npm run integrity:check
npm run status:final
pwsh -NoProfile -File scripts/Test-CheckinHealth.ps1
pwsh -NoProfile -File scripts/Scan-PublicSafety.ps1
```

环境检查不会安装依赖、恢复调度或修改浏览器设置。配置与本机状态都保存在被 Git 忽略的文件中；公开分享使用 scripts/Export-PublicBundle.ps1。

## 模块边界

- automation-browser：项目浏览器启动。
- runtime-config 与 shared/config-schema.json：配置加载、结构校验、派生路径。
- browser 与站点适配器：页面动作和完成证据。
- submission-guard：提交记录和有限恢复。
- scripts：Windows 会话、人工交接和调度。

后续测试按功能命名；修改已有日期测试覆盖的功能时再逐步迁移，不只为改名批量移动测试。
