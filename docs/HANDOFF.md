# LarkBridge for Mac 交接

## 新对话接续，先读

- 请在包含 `.git` 的 `lark_bridge_mac/` 仓库根打开新对话，先运行 `git status --short`，同时核对 staged 与 unstaged 变化，并阅读当前工作树中的本文件。不要直接采用索引或 HEAD 中的旧版 `HANDOFF.md`，也不要清理、重置或覆盖现有修改。
- 当前本地 `main` 与 `origin/main` 均为 `602a508`：`c125c5c` 是已推送的 `0.1.1` 核心（关联 issue [#2](https://github.com/disdrug/lark_bridge/issues/2) 已关闭），后续提交已加入无内置 Copilot CLI、中文菜单名兼容和 `0.1.2` 分发准备。用户本轮已授权发 `v0.1.2` prerelease；实际操作仍以最终回归、修复后安装包验收和 GitHub 发布结果为准。
- 接续状态以当前工作树为准。保留全部已有修改，不清理、不重置、不覆盖，也不手动改动真实 Git 索引。

## 当前状态

- **目标。** 从现有 `0.1.0` 安装升级到 `0.1.2`，最终发布未签名、未公证的 `v0.1.2` GitHub prerelease。`0.1.2` 目前仍未发布；修复打包缺陷并重新构建后，完成必要回归、双架构检查和真实安装升级验收，再发布 Release。
- **版本与包边界。** `0.1.1` 核心已由 `c125c5c` 推送；当前下载 URL、PKG/离线资产名、README、安装文档、测试夹具和固定脚本摘要已统一切换到 `0.1.2`。`0.1.0`/`0.1.1` 包不能代替 `0.1.2`，修复 `src/config.js` 白名单前生成的 `0.1.2` ZIP/PKG 也缺少必需运行时文件，均不得用于安装、升级或分发。
- **Copilot CLI 与模型策略。** ZIP 与 PKG 只携带 Node、SDK 和生产依赖，不携带 Copilot CLI，也不携带 SDK 平台可选运行时。用户已有且 `copilot --version` 可用的系统 CLI 直接复用，缺少时唯一安装命令为 `npm install -g @github/copilot`，需要目标机已有 npm，登录另行提示。未对所有 Intel 版本完成实测，不承诺所有 Intel 版本兼容。系统 CLI 探测、协议和登录预检均在停止旧服务前完成，检查或升级失败不得停止旧服务。Bridge 不传 `--model`，也不在会话配置写入 `model` 或 `reasoningEffort`；新建会话沿用系统 CLI、账号与配置解析出的默认模型（可能为 `auto` 或具体型号），恢复已有会话沿用会话保存的模型选择。模型入口在本机 Copilot CLI，不在 LarkBridge `config.json`。
- **已完成但不再充分的构建验收。** `1ea92fb` 在获批 macOS 隔离环境通过完整 `377/377` 和下载模拟 `21/21`。arm64 与 x64 的 ZIP、PKG 共 4 份产物及 4 份对应校验全部生成并通过检查，均不含 Copilot CLI。逐项独立核对后，每个架构的 `2071` 个文件及内容一致。arm64 运行时烟测通过，x64 仅完成静态校验。该轮没有执行真实安装、升级或服务修改，且早于 `src/config.js` 打包白名单缺陷的发现，不能证明现有候选 ZIP/PKG 可用于真实安装或升级。
- **已解决的构建阻塞。** macOS 26 配对 AppleDouble 元数据和离线 ZIP 大清单管道 `SIGPIPE` 两个阻塞均已解决，`1ea92fb` 的双架构构建未再复现。
- **已发现并正在修复的打包缺陷：遗漏 `src/config.js`。** `scripts/build-offline.js` 的敏感文件名过滤曾误把运行时 `src/config.js` 排除，导致此前生成的 `0.1.2` ZIP 与 PKG 缺少该文件。当前本地工作树已开始修正白名单判断；仍需在 ZIP 生成器和 PKG 校验中强制检查必需运行时文件、补齐测试并重新构建双架构包。修复前旧候选包全部作废。
- **发布阻塞二：中文 ZIP 清单修复尚未复验。** 本地工作树已修改 `scripts/build-pkg.sh`、发布工作流及测试，移除 macOS `awk` 多字节依赖并覆盖中文条目和工具错误；这些改动尚未提交，也未在 Mac 隔离环境或远端工作流复验。第 5 次托管预览失败不能记为通过。
- **Mac 运行态进度。** 个人 Mac 已从 `0.1.0` 升级到 `0.1.2`，随后更新到 `602a508` 并核验运行文件完整；服务单实例、飞书在线、Copilot 登录、原配置和绑定保留，启动日志无错误和警告，中文菜单指令已实际验证成功。该源码升级结果不能替代修复后 ZIP/PKG 的真实安装验收。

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

1. 完成 `src/config.js` 打包漏项修复：确认离线源码白名单已修正，并在 ZIP 生成器和 PKG 校验中强制检查该文件与其他必需运行时入口；合并本地中文 ZIP 清单修复。修复前的 `0.1.2` 候选包全部作废。
2. 在最终工作树执行 WSL `npm ci`、完整 `npm test`、下载模拟及受影响打包与工作流检查，并复核最终差异和公开内容不含秘密或生成包。
3. 在获批 macOS 环境重新完成 arm64 与 x64 的 ZIP、PKG 构建和校验，确认必需运行时文件（含 `src/config.js`）、无 Copilot CLI、目标架构 `koffi`、文件数与内容一致，且非 ASCII 条目或任何工具错误都不会被误判为通过。
4. 最终改动提交并推送后，以完整 40 位 SHA 手动运行 `publish=false` 双架构预览，两个架构都必须实际完成并通过 artifact 校验。不得创建 tag、draft 或 GitHub Release。
5. 在受控 Mac 或获批快照上用修复后的包完成 `0.1.0` 到 `0.1.2` 的真实安装升级、配置与绑定保留、单实例、状态检查、中文菜单文字消息、缺少 CLI 提示和回滚验收；个人 Mac 的 `602a508` 源码升级与中文指令核验已经完成，但不能替代安装包验收。
6. 门禁通过并按用户决定发布 `v0.1.2` prerelease。资产保持 5 项：arm64 PKG、x64 PKG、两份对应 `.pkg.sha256`、`download-pkg.sh`。发布后实际下载并核对文件名、清单与校验。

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
