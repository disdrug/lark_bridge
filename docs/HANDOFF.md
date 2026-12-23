# LarkBridge for Mac 交接

## 新对话接续，先读

- 请在包含 `.git` 的 `lark_bridge_mac/` 仓库根打开新对话，先运行 `git status --short`，同时核对 staged 与 unstaged 变化，并阅读当前工作树中的本文件。不要直接采用索引或 HEAD 中的旧版 `HANDOFF.md`，也不要清理、重置或覆盖现有修改。
- `main` 与 `origin/main` 已到 `92e738d64cb7effe8e05f37d2fa64ed729c69794`，包含 macOS 测试临时目录修复。此前 `b638c303` 修复 AppleDouble 提取检查，`146c380` 加入用户 CLI 优先与安装兜底。`c125c5c` 是已推送的 `0.1.1` 核心，关联 issue [#2](https://github.com/disdrug/lark_bridge/issues/2) 已关闭。没有 `v0.1.1` 的 PKG 发布或 GitHub Release，`v0.1.2` 也尚未发布。
- `0.1.2` 的版本迁移、PKG、升级和发布流程已进入 `3f561711`。GitHub 托管 Intel macOS 15 第 2 次构建使用过携带内置 Copilot 的旧候选，PKG 构建、系统安装和随包 Node 启动成功，但包内 `runtime/bin/copilot` 报 dyld TLS 错误并退出 `134`，`arm64` 在排队后被取消；第 3 次托管预览因 Mac 容量不足，两个架构均未执行。个人 Mac 是 arm64 且系统 Copilot 可用，首次 `351/367` 中的 14 项临时目录路径别名和 2 项真实 Copilot 干扰已在 `92e738d` 修复，该提交真实复测 16 项均修复。复测首跑为 `366/367`，仅 `test/copilot-core.test.js:748` 并发两次文件上传的完成顺序互换，两条记录的路径和内容一致；产品未承诺该并发完成顺序，测试已改为不依赖顺序并保留逐条内容、次数、作用域和其它顺序断言。同环境定向 `29/29`、完整复跑 `367/367` 和下载模拟 `21/21` 均通过。最新决策是 ZIP 与 PKG 完全不打包 Copilot CLI，只携带 Node、SDK 和生产依赖，无内置 CLI 的新版尚待个人 Mac 复测。当前工作树包含并行中的代码与文档改动，未创建 `v0.1.2` tag 或 Release。
- 当前工作树是唯一接续来源。保留全部已有修改和现有人工暂存状态；最新人工决策是完整回归通过后先提交并推送到 `main`，再运行 `publish=false` 双架构构建，个人 Mac 验收前不创建 Release。

## 当前状态

- **目标。** 从现有 `0.1.0` 安装升级到 `0.1.2`，最终发布未签名、未公证的 `v0.1.2` GitHub prerelease。`0.1.2` 目前是本地候选，完整回归、双架构预览构建和个人 Mac 隔离验收完成前不发布 Release。
- **版本边界。** `0.1.1` 核心已由 `c125c5c` 推送；当前下载 URL、PKG/离线资产名、README、安装文档、测试夹具和固定脚本 SHA-256 已统一切换到 `0.1.2`。`0.1.1` 仅保留在真实历史、身份兼容和旧 ZIP 兼容说明中。
- **Copilot CLI 策略。** ZIP 与 PKG 只携带 Node、SDK 和生产依赖，不携带 Copilot CLI。用户已有且 `copilot --version` 可用的系统 CLI 直接复用；缺少时唯一安装命令为 `npm install -g @github/copilot`，需要目标机已有 npm，登录另行提示。删除所有备用版本命令和内置副本假设。未对所有 Intel 版本完成实测，不承诺所有 Intel 版本兼容；升级检查失败不得停止旧服务。
- **本地变更范围。** 并行代码负责人正在移除 ZIP/PKG 的 Copilot CLI 载荷并保留系统 CLI 预检；文档同步移除内置假设、备用安装命令和旧兼容承诺。显式外部 `copilotPath` 严格生效，否则使用系统 `copilot`；选中路径写入用户配置与 LaunchAgent，并在停止旧服务前完成可用性、协议和登录检查。
- **测试记录。** 个人 Mac（arm64，系统 Copilot 可用）在 `92e738d` 上真实复测，首次 16 项失败均已修复；复测首跑 `366/367` 的唯一失败来自 `test/copilot-core.test.js:748` 并发上传顺序互换，产品未承诺固定顺序，已仅修正该测试的不确定性。修正后该定向用例连续 `30/30` 通过，`copilot-core.test.js` 连续 `5/5` 次均为 `29/29`。同环境完整复跑 `367/367`、下载模拟 `21/21` 通过。该提交上 WSL `npm ci` 成功，symlink `TMPDIR` 下完整 `npm test` 为 `367/367`。移除 Copilot CLI 载荷和新版预检代码仍需完成最终 WSL 全量回归与双架构预览，必须重跑。
- **未验证。** 去掉 Copilot CLI 后的当前候选尚未完成 WSL 完整回归、双架构预览构建与 artifact、个人 Mac 隔离安装/升级复测、真实 GUI 与飞书闭环。GitHub 托管第 2 次构建的旧内置候选启动失败与第 3 次构建容量不足均已确认，不能写成个人 Mac 或两架构构建通过。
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
- 升级复用现有配置，先检查系统 Copilot CLI 的可用性、协议和登录，再停止旧后台、切换新版本、启动并验证。预检或安装失败时保留旧服务和旧配置继续运行，不得先停服务。成功后保留身份配置、绑定、工作区、入站文件和记忆，避免半升级或双实例。
- 升级不是飞书命令，不通过 `/new`、reset 或卡片触发。若 `/Applications/LarkBridge.app` 仍是 `0.1.0` 或未包含显式 `--upgrade` 的 `0.1.1`，不能靠旧版脚本完成升级，需先安装 `0.1.2` PKG。
- `Info.plist` 保持 `NSHighResolutionCapable=true`，版本、PKG、README 与固定下载脚本摘要由定向测试共同校验。

## 下一步，仅执行这些

1. 协调并行代码与文档收尾，确认 ZIP/PKG 不含 Copilot CLI 后执行 WSL 完整回归，重点复核打包、系统 CLI 预检、旧服务保护、下载模拟、PKG 与升级回滚。
2. 完整回归通过且用户确认后，复核最终 `git diff --cached`、`git diff` 和当前 `docs/HANDOFF.md`，确认全部最终内容与文件模式。保留现有修改，不包含任何个人配置、日志、凭据或生成包。随后统一 `git add`、`commit`、`push` 到 `main`；不要只提交暂存区而漏掉工作树中的最终内容。
3. 在 GitHub Actions 手动运行 **Build and Publish macOS PKG**，分支选择 `main`，`release_sha` 填已推送提交的完整 40 位 SHA，设置 `publish=false`。确认 arm64 与 x64 载荷均不含 Copilot CLI，Node、SDK、PKG 与校验全部通过；此步骤不得创建 tag、draft 或 GitHub Release。
4. 在个人 Mac 的隔离环境中使用已有可用系统 Copilot CLI 和独立测试飞书应用完成原生复测，验证 PKG/ZIP 安装、缺少 CLI 的提示、两条等价升级路径、旧服务保护、回滚、GUI 启动与真实飞书闭环。不得停止、改配或覆盖正式应用，不得接触个人主机名、凭据或其他私密信息。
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
