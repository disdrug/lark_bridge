# LarkBridge for Mac 交接

## 新对话接续，先读

- 请在包含 `.git` 的 `lark_bridge_mac/` 仓库根打开新对话，先运行 `git status --short`，同时核对 staged 与 unstaged 变化，并阅读当前工作树中的本文件。不要直接采用索引或 HEAD 中的旧版 `HANDOFF.md`，也不要清理、重置或覆盖现有修改。
- 当前本地 `main`、`origin/main` 与 tag `v0.1.2` 均为 `2a8afdd315b0cffb5eaeb4bc1afd38eceac21108`。GitHub Actions [#6](https://github.com/disdrug/lark_bridge/actions/runs/51440225533) 已成功完成并发布 `v0.1.2`；后续接续无需再次发布。
- 接续状态以当前工作树为准。保留全部已有修改，不清理、不重置、不覆盖，也不手动改动真实 Git 索引。

## 当前状态

- **发布已完成。** [v0.1.2](https://github.com/disdrug/lark_bridge/releases/tag/v0.1.2) 已由 Actions #6 从 `2a8afdd` 发布为 GitHub prerelease，包含 arm64/x64 PKG、两份对应 `.pkg.sha256` 和 `download-pkg.sh` 共 5 项资产。PKG 未签名、未公证，预发布不是 Latest。发布已完成，不得修改 tag/Release 或再次运行发布流程。
- **版本与包边界。** `c125c5c` 是已推送的 `0.1.1` 核心，关联 issue [#2](https://github.com/disdrug/lark_bridge/issues/2) 已关闭。当前 `0.1.2` 发布包来自 `2a8afdd`；`0.1.0`/`0.1.1` 包和修复 `src/config.js` 白名单前生成的缺文件候选均不能替代该发布包。
- **Copilot CLI 与模型策略。** ZIP 与 PKG 只携带 Node、SDK 和生产依赖，不携带 Copilot CLI，也不携带 SDK 平台可选运行时。用户已有且 `copilot --version` 可用的系统 CLI 直接复用，缺少时唯一安装命令为 `npm install -g @github/copilot`，需要目标机已有 npm，登录另行提示。未对所有 Intel 版本完成实测，不承诺所有 Intel 版本兼容。系统 CLI 探测、协议和登录预检均在停止旧服务前完成，检查或升级失败不得停止旧服务。Bridge 不传 `--model`，也不在会话配置写入 `model` 或 `reasoningEffort`；新建会话沿用系统 CLI、账号与配置解析出的默认模型（可能为 `auto` 或具体型号），恢复已有会话沿用会话保存的模型选择。模型入口在本机 Copilot CLI，不在 LarkBridge `config.json`。
- **打包与工作流修复已交付。** `2a8afdd` 修正 `src/config.js` 漏项、中文 ZIP 清单在 BSD `awk` 下的多字节校验，以及必需运行时文件和工作流校验。GitHub Actions #6 已在该提交上成功生成并发布双架构 PKG；修复前缺少 `src/config.js` 的候选包不得使用。
- **Mac 核验边界。** Mac 已从 `0.1.0` 升级到 `0.1.2`，源码更新到 `602a508`。`602a508` 与发行源 `2a8afdd` 的运行时源码一致，`2a8afdd` 额外完成打包与发布校验修复。运行文件、服务单实例、飞书在线、Copilot 登录、原配置与绑定保留和中文指令解析已核验；**尚未在飞书客户端真实点击菜单**。源码核验不替代目标机真实 PKG 安装升级或飞书菜单点击验收。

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

## 接续事项

- 发布已完成，不重新创建 tag/Release，不重跑 `publish=true`，不修改 Actions #6 或 `v0.1.2` 资产。
- 如继续真机验收，只补做飞书客户端真实点击“新建会话”“切换会话”及必要的目标机 PKG 安装升级验证；这些补验不触发重新发布。
- `602a508` 的 Mac 源码升级与发行运行代码一致，但尚未完成真实飞书菜单点击；不得把源码核验写成该验收已通过。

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
