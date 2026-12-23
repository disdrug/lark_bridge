# LarkBridge for Mac 交接

## 新对话接续，先读

- 请在包含 `.git` 的 `lark_bridge_mac/` 仓库根打开新对话，先运行 `git status --short`，同时核对 staged 与 unstaged 变化，并阅读当前工作树中的本文件。不要直接采用索引或 HEAD 中的旧版 `HANDOFF.md`，也不要清理、重置或覆盖现有修改。
- `main` 与 `origin/main` 都在 `c125c5c`。该提交是已推送的 `0.1.1` 核心，包含已关闭的 issue [#2](https://github.com/disdrug/lark_bridge/issues/2)。现有 tag 仍是 `v0.1.0`，没有 `v0.1.1` 的 PKG 发布或 GitHub Release。
- 此前的 13 个 PKG、升级、发布和文档文件仍保留在本地暂存或未暂存状态；本地候选现已完整迁移为 `0.1.2`，并同步更新 `package.json`、`package-lock.json`、发布脚本、测试与相关文档。这些改动尚未 `commit`、尚未 `push`、未创建 `v0.1.2` tag、未触发 GitHub Actions。重新 clone 只能得到 `c125c5c`。
- 当前工作树是唯一接续来源。保留全部已有修改和现有人工暂存状态；最新人工决策是完整回归通过后先提交并推送到 `main`，再运行 `publish=false` 双架构构建，个人 Mac 验收前不创建 Release。

## 当前状态

- **目标。** 从现有 `0.1.0` 安装升级到 `0.1.2`，最终发布未签名、未公证的 `v0.1.2` GitHub prerelease。`0.1.2` 目前是本地候选，完整回归、双架构预览构建和个人 Mac 隔离验收完成前不发布 Release。
- **版本边界。** `0.1.1` 核心已由 `c125c5c` 推送；当前下载 URL、PKG/离线资产名、README、安装文档、测试夹具和固定脚本 SHA-256 已统一切换到 `0.1.2`。`0.1.1` 仅保留在真实历史、身份兼容和旧 ZIP 兼容说明中。
- **本地变更范围。** macOS PKG 构建与下载、`.github` 发布工作流、README/安装与 PKG 文档、用户态 `--upgrade`/状态入口、版本一致性检查，以及 PKG、下载脚本、工作流和升级测试。升级健康检查修复由并行负责人处理；不要修改 `scripts/lib/installer.js` 或与其写集冲突，`test/upgrade.test.js` 的本轮版本迁移只改目标版本号。
- **测试记录。** 版本迁移前的完整 WSL 自动化记录为 `357/357`。本次已完成版本一致性、PKG、工作流、下载脚本离线 mock 与脚本语法定向检查；升级健康测试正在并行同步。最终状态以另行安排的完整回归为准，不记录中间态结果。
- **未验证。** 完整回归、GitHub Actions 双架构预览构建、个人 Mac 隔离安装和升级、真实 GUI 启动、真实飞书闭环和 GitHub Release 均未完成。Windows 或模拟测试不能表述为原生发布通过。
- **交接状态。** 当前不提交、不推送，也不手动改动真实 Git 索引。后续从最终工作树继续。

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
- 升级复用现有配置，以现有 `appId` 停止旧后台、切换新版本、启动并验证。保留身份配置、绑定、工作区、入站文件和记忆。失败时恢复到升级前可用状态，避免半升级或双实例。
- 升级不是飞书命令，不通过 `/new`、reset 或卡片触发。若 `/Applications/LarkBridge.app` 仍是 `0.1.0` 或未包含显式 `--upgrade` 的 `0.1.1`，不能靠旧版脚本完成升级，需先安装 `0.1.2` PKG。
- `Info.plist` 保持 `NSHighResolutionCapable=true`，版本、PKG、README 与固定下载脚本摘要由定向测试共同校验。

## 下一步，仅执行这些

1. 由用户另行安排完整回归，重点复核下载脚本模拟、PKG 构建/校验、工作流测试、升级与回滚测试；在 WSL/Linux 或 macOS 补跑本轮被 Windows 跳过的动态升级用例。真实 Mac GUI 和飞书仍标记未验证。
2. 完整回归通过后，复核最终 `git diff --cached`、`git diff` 和当前 `docs/HANDOFF.md`，确认全部最终内容与文件模式。保留现有修改，不包含任何个人配置、日志、凭据或生成包。随后统一 `git add`、`commit`、`push` 到 `main`；不要只提交暂存区而漏掉工作树中的最终内容。
3. 在 GitHub Actions 手动运行 **Build and Publish macOS PKG**，分支选择 `main`，`release_sha` 填已推送提交的完整 40 位 SHA，设置 `publish=false`。确认 arm64 与 x64 两个架构的原生预览构建、载荷与校验全部通过；此步骤不得创建 tag、draft 或 GitHub Release。
4. 在个人 Mac 的隔离环境中使用独立测试飞书应用和凭据完成原生验收，验证 PKG 安装、两条等价升级路径、回滚、GUI 启动与真实飞书闭环。不得停止、改配或覆盖正式应用，不得接触个人主机名、凭据或其他私密信息。
5. 只有个人 Mac 隔离验收通过并获得后续发布决策后，才使用相同提交运行 `publish=true`，发布未签名、未公证的 `v0.1.2` prerelease。个人 Mac 验收前不发布 Release。
6. Release 应包含 5 个资产：arm64 PKG、x64 PKG、两份对应 `.pkg.sha256`、`download-pkg.sh`。发布后实际下载并核对文件名、清单与校验，再记录结果。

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
