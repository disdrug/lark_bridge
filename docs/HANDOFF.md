# LarkBridge for Mac 交接

## 新对话接续，先读

- 请在包含 `.git` 的 `lark_bridge_mac/` 仓库根打开新对话，先运行 `git status --short`，同时核对 staged 与 unstaged 变化，并阅读当前工作树中的本文件。不要直接采用索引或 HEAD 中的旧版 `HANDOFF.md`，也不要清理、重置或覆盖现有修改。
- `main` 与 `origin/main` 当前均为 `cf30b38ac7bd5966460f14ee54a99b26e65a1347`。`c125c5c` 是已推送的 `0.1.1` 核心，关联 issue [#2](https://github.com/disdrug/lark_bridge/issues/2) 已关闭。`v0.1.2` 尚未发布，未创建 `v0.1.2` tag 或 GitHub Release。
- 当前工作树包含 PKG AppleDouble 与工作流清单校验两处修复，是唯一接续来源。保留全部已有修改，不清理、不重置、不覆盖，也不手动改动真实 Git 索引。

## 当前状态

- **目标。** 从现有 `0.1.0` 安装升级到 `0.1.2`，最终发布未签名、未公证的 `v0.1.2` GitHub prerelease。`0.1.2` 目前仍未发布，完整回归、双架构预览与获批隔离环境验收全部通过后再决定发布。
- **版本边界。** `0.1.1` 核心已由 `c125c5c` 推送。当前下载 URL、PKG/离线资产名、README、安装文档、测试夹具和固定脚本摘要已统一切换到 `0.1.2`。`0.1.1` 仅保留在真实历史、身份兼容和旧 ZIP 兼容说明中。
- **Copilot CLI 策略。** ZIP 与 PKG 只携带 Node、SDK 和生产依赖，不携带 Copilot CLI，也不携带 SDK 平台可选运行时。用户已有且 `copilot --version` 可用的系统 CLI 直接复用，缺少时唯一安装命令为 `npm install -g @github/copilot`，需要目标机已有 npm，登录另行提示。未对所有 Intel 版本完成实测，不承诺所有 Intel 版本兼容。系统 CLI 探测、协议和登录预检均在停止旧服务前完成，检查或升级失败不得停止旧服务。
- **无 CLI 候选验收。** `cf30b38` 已在 macOS 隔离环境完整通过 `373/373` 和下载模拟 `21/21`，两份不含 Copilot CLI 的 ZIP 各 `2070` 项检查全部通过。该结果不能替代最新工作树的最终完整回归。
- **修复状态。** PKG 在 macOS 26 上被配对 AppleDouble 条目拦下，打包脚本与测试修复已落地。校验器允许单个合法根标记 `.` 或 `./` 和成对伴随项，并在临时目录完全展开 PKG 后核对可信暂存内容，确认最终载荷不含 AppleDouble 元数据。第四次托管预览中，Intel 因大清单经管道触发 `SIGPIPE` 而被误报为缺少 SDK，arm64 因无可用 runner 被取消，该轮双架构预览不能记为通过。工作流及其测试修复已落地。两处修复的最终结果以最新工作树的完整回归和双架构预览验证为准。
- **验证门禁。** 最新工作树需通过 `npm ci`、完整 `npm test`、下载模拟及打包与工作流检查，并复核最终差异和公开内容。验证完成前不提交、不推送。

## 正式环境隔离原则

- 不得停止、改配、覆盖或重启现场正式应用，也不得读取或外发其 `config.json`、凭据、日志、消息、附件和工作区内容。
- 原生安装与升级验证只能使用专用测试 Mac、可回滚 VM 或获批隔离快照，并使用独立测试飞书应用、独立配置和独立凭据；同一 `appId` 不得同时运行两个后台实例。
- PKG 会写入全局 `/Applications/LarkBridge.app`，源码目录或模拟测试不能代替隔离安装验证。测试记录只保留脱敏结论。

## 已交付的 `0.1.1` 核心

- 首次本人私聊自动绑定，旧配置单一本人 ID 兼容。绑定按 `appId` 哈希独立存放。暂无专用无损解绑，`/new` 和普通 reset 都不等于重新绑定。
- `/new` 建立新会话，并在后台总结旧会话到按用户隔离的记忆，最多 50 条、64 KiB。只保存偏好、身份、习惯，失败保留旧成功版本。
- AI Credits 只在当前用户消息获得可靠数据时追加一次，后台总结和其他用户调用不计入。
- `/sessions` 仅展示当前进程、当前绑定用户、当前聊天和当前工作区创建的会话，支持分页、预览和恢复，重启后失效。
- 入站附件进入 `<workspace>/lark_file/msg-<随机>/<原文件名>`，单文件小于 `100,000,000` 字节，旧 `inbox` 不迁移。回传支持当前用户可读的工作区外普通文件，单文件非空且不超过 `30,000,000` 字节。
- 旧 `application.bot.menu_v6` 仅保留排查兼容，不要求修复。`/send` 已取消。完整配置发现和本机 Agent 工具仍受受信任设备与账户边界约束。
- 配置位于 `~/Library/Application Support/LarkBridgeMac/config.json`，目录 `0700`、文件 `0600`。日志在 `~/Library/Logs/LarkBridgeMac/`，LaunchAgent 为 `com.larkbridge.mac`。

## 升级与 PKG 行为

- 老用户仅一人，接受适当人工步骤。已取消 `postinstall` 等过度兼容要求，PKG 只安装 `/Applications/LarkBridge.app`，最终程序路径为 `/Applications/LarkBridge.app/Contents/Resources/LarkBridge`。
- **普通用户路径。** 安装 PKG 后打开 `/Applications/LarkBridge.app` 一次。已有有效规范配置时自动沿用，不要求重新输入身份或重新绑定。新用户按提示初始化。
- **本机 Agent 等价路径。** 以当前普通用户运行 `/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh --upgrade`，然后运行同目录 `scripts/status-mac.sh` 核验。它替代普通用户打开应用这一步，二者择一，不要叠加执行。
- 升级复用现有配置，先检查系统 Copilot CLI 的可用性、协议和登录，再停止旧后台、切换新版本、启动并验证。预检或安装失败时保留旧服务和旧配置继续运行，不得先停服务。成功后保留身份配置、绑定、工作区、入站文件和记忆，避免半升级或双实例。
- 升级不是飞书命令，不通过 `/new`、reset 或卡片触发。若 `/Applications/LarkBridge.app` 仍是 `0.1.0` 或未包含显式 `--upgrade` 的 `0.1.1`，不能靠旧版脚本完成升级，需先安装 `0.1.2` PKG。
- `Info.plist` 保持 `NSHighResolutionCapable=true`，版本、PKG、README 与固定下载脚本摘要由定向测试共同校验。

## 下一步，仅执行这些

1. 在最新工作树执行完整回归，至少包含 `npm ci`、`npm test`、下载模拟及受影响的打包与工作流检查，并在结束后复核最终差异和公开内容。
2. 完整回归通过后，复核最终差异、文件模式和公开内容，明确暂存并提交、快进推送到 `main`。不得包含个人配置、日志、凭据、内部信息或生成包。
3. 推送后以该提交完整 40 位 SHA 手动运行 `publish=false` 双架构预览，确认两份载荷不含 Copilot CLI 与 SDK 平台运行时，保留 SDK 本体和目标架构 `koffi`，校验 Node、PKG 与 artifact。不得创建 tag、draft 或 GitHub Release。
4. 在获批隔离环境完成 PKG/ZIP 安装、缺少 CLI 提示、两条等价升级路径、旧服务保护、回滚、GUI 与真实飞书闭环验收。未通过前不运行 `publish=true`。
5. 发布决策通过后发布 `v0.1.2` prerelease，资产保持 5 项：arm64 PKG、x64 PKG、两份对应 `.pkg.sha256`、`download-pkg.sh`。发布后实际下载并核对文件名、清单与校验。

## 文档索引

- [项目 README](../README.md)
- [PKG 方案](pkg.md)
- [新版需求基线](bridge-prd.md)
- [飞书配置与排障](FEISHU.md)
- [旧菜单按钮诊断](button-diagnosis.md)
- [员工安装与升级指引](INSTALL_AGENT.md)
- [离线安装与分发](offline-install.md)
- [Copilot 会话能力](copilot-sessions.md)
- [运行时提示词](../prompt.md)
