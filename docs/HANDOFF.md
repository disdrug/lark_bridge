# LarkBridge for Mac 0.1.3 交接

## 新对话接续，先读

- 请在包含 `.git` 的仓库根打开新对话，先阅读 [仓库执行约定](../AGENTS.md)、运行 `git status --short` 并查看当前工作树。保留已有修改，不清理、不重置、不覆盖，也不手动改动 Git 索引。
- 当前 `package.json` 为 `0.1.3`；已推送的 `0.1.3` 功能基线是 `51d75d7`，当前分支在其上还包含后续小修。尚无 `v0.1.3` tag、GitHub Release 或可下载资产，不得把 `download-pkg.sh` 或历史发布 URL 写成当前可用入口。
- `0.1.3` 目前只有 Mac 本地服务健康结果；本机已实测 Node 26 和原生 macOS 前提。该结果不代表真实 PKG 安装升级、签名公证或公开下载已经验收。
- 长期只交付 Apple Silicon M 系列原生 `arm64` PKG 及同名 `.pkg.sha256`：`LarkBridge-0.1.3-macos-arm64.pkg` 与 `LarkBridge-0.1.3-macos-arm64.pkg.sha256`。不再构建、测试或发布 Intel `x64` 包。
- Git 仅用于代码同步。默认本地构建不发布、不安装、不影响现有服务；只有用户明确要求并先备份时才安装或升级。不使用 GitHub Actions 或托管 runner；旧 workflow 已移除。
- 本机构建目标为 `Mac.51vr.local` 的 `/Users/disdrug/code/lark/lark_bridge`。已有“更新 lark_bridge”会话须经用户授权由协调者直派，子 Agent 不得自行创建、调用或转派其他会话。
- 本机入口已落地为 `npm run build:mac-local`（等价 `bash scripts/build-mac-local.sh`）；用户已在 Mac 本机时直接执行，无需再次确认或转交会话。脚本不接受构建参数，仅支持 `--help`，内部依次调用 `node scripts/build-offline.js --arch arm64` 和 `bash scripts/build-pkg.sh arm64`；首次输出到 `artifacts/macos-arm64/0.1.3/`，重复构建使用 `0.1.3-2/` 等新目录。

## 当前状态

- **本地运行。** 已有 `0.1.3` 只在 Mac 本机服务通过健康检查；没有真实 Release，不承诺下载可用，也不将此结论扩展为任何目标机的安装升级验收。
- **分发范围。** `scripts/build-offline.js` 仍保留历史双架构能力、`scripts/build-pkg.sh` 仍可识别 `x64`，但新规范明确禁止调用 Intel 路径。旧 `.github/workflows` 已移除；`scripts/download-pkg.sh` 仅为历史或未来真实发布时的可选通道，沿用原版本约定并拒绝 Intel。
- **包边界。** ZIP 与 PKG 携带固定 Node `26.15.1`、SDK 和生产依赖，不携带 Copilot CLI，也不携带 SDK 平台可选运行时。目标机复用已有且 `copilot --version` 可用的系统 CLI；缺少时由用户在已有 npm 的普通用户环境执行 `npm install -g @github/copilot`，登录另行完成。
- **当前工具约束。** 构建必须在 Apple Silicon 原生 macOS 本机进行，使用 Node/npm 与 Apple 命令行打包工具，并准备联网或 `.cache/offline-build/` 校验缓存。默认构建只产出被 Git 忽略的 `artifacts/` 文件，不提交安装包、缓存或本地配置。
- **升级保护。** 预检或安装失败不得破坏现有服务与配置。只有用户明确要求安装或升级时，才先在仓库外 `0700` 私有目录备份配置目录、LaunchAgent、现有 app 或上一版 PKG，以及需要保留的工作区；安装器内部事务回滚不是持久备份，不能替代这一步。

## 正式环境隔离原则

- 不得停止、改配、覆盖或重启现场正式应用，也不得读取或外发其 `config.json`、凭据、日志、消息、附件和工作区内容。
- 原生安装与升级验证只能使用专用测试 Mac、可回滚 VM 或获批隔离快照，并使用独立测试飞书应用、独立配置和独立凭据；同一 `appId` 不得同时运行两个后台实例。
- PKG 会写入全局 `/Applications/LarkBridge.app`，源码目录或模拟测试不能代替隔离安装验证。测试记录只保留脱敏结论。

## 当前能力与继承的 `0.1.1` 核心

- 首次本人私聊自动绑定，旧配置单一本人 ID 兼容。绑定按 `appId` 哈希独立存放。暂无专用无损解绑，`/new` 和普通 reset 都不等于重新绑定。
- `/new` 建立新会话，并在后台总结旧会话到按用户隔离的记忆，最多 50 条、64 KiB。只保存偏好、身份、习惯，失败保留旧成功版本。
- AI Credits 只在当前用户消息获得可靠数据时追加一次，后台总结和其他用户调用不计入。
- `/sessions` 仅展示当前进程、当前绑定用户、当前聊天和当前工作区创建的会话，支持分页、预览和恢复，重启后失效。
- 入站附件进入 `<workspace>/lark_file/msg-<随机>/<原文件名>`，单文件小于 `100,000,000` 字节，旧 `inbox` 不迁移。回传支持当前用户可读的工作区外普通文件，单文件非空且不超过 `30,000,000` 字节。
- 旧 `application.bot.menu_v6` 仅保留排查兼容，不要求修复。`/send` 已取消。完整配置发现和本机 Agent 工具仍受受信任设备与账户边界约束。
- 配置位于 `~/Library/Application Support/LarkBridgeMac/config.json`，目录 `0700`、文件 `0600`。日志在 `~/Library/Logs/LarkBridgeMac/`，LaunchAgent 为 `com.larkbridge.mac`。

## 升级与 PKG 行为

- 不提供未发布 Release 的下载说明或旧式命令。`download-pkg.sh` 只在未来确有真实 Release 时作为可选下载通道，并继续拒绝 Intel。
- 入口只在 `artifacts/macos-arm64/<version>/`（重复构建为 `<version>-N`）生成未签名的内部 `LarkBridge-0.1.3-macos-arm64.pkg` 及同名 `.pkg.sha256`。脚本内部使用临时目录，不调用签名、公证或发布，不会打开、安装或重启现有服务。
- 本地交付前在入口本次打印的 `artifacts/macos-arm64/0.1.3/`（或后续 `-N` 目录）执行 `shasum -a 256 -c LarkBridge-0.1.3-macos-arm64.pkg.sha256`，并核对 sidecar 为 64 位小写哈希、两个空格和精确文件名；旧版本或旧 `x64` 文件不得混入交付。
- 入口已自动校验 sidecar、SHA-256、唯一 `Applications/LarkBridge.app`、必需运行时文件与执行权限、manifest/版本、`runtime/bin/node` 仅 `arm64` 与 `26.15.1`，并在隔离 `HOME`/`COPILOT_HOME` 下导入 `src/index.js` 确认入口可用；无需重复运行会触碰服务的 smoke。
- 只有用户明确授权安装或升级时才先备份。已有配置用户由本机 Agent 或普通用户显式执行 `/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh --upgrade`，或打开 `/Applications/LarkBridge.app` 一次，二者择一。
- 升级复用现有配置，先检查系统 Copilot CLI 的可用性、协议和登录，再停止旧后台、切换新版本、启动并验证。预检或安装失败时保留旧服务和旧配置继续运行，不得先停服务；不得用卸载、`--purge`、`reset` 或删除用户数据回退。
- 安装或升级后的状态核验只读执行 `scripts/status-mac.sh`，仅汇报脱敏健康状态和退出码；不在未授权时发送真实飞书消息或触发额外服务操作。

## 接续事项

- 统一入口 `scripts/build-mac-local.sh` 与 `npm run build:mac-local` 已落地；用户在本机时直接运行，不要求额外确认，也不要求经由其他会话。
- 如有构建任务，仅在本机按该入口生成和校验 arm64 交付物；不发布、不安装、不重启服务，不运行 GitHub Actions，不测试或发布 Intel。
- 如需安装升级验收，只在用户明确授权并完成备份后进行，只验证实际产物与脱敏状态；不得把 `0.1.3` 写成已有 Release 或可下载。
- 保留当前本地服务工作状态，除非用户明确要求变更。

## 文档索引

- [仓库执行与交付约定](../AGENTS.md)
- [项目 README](../README.md)
- [PKG 方案](pkg.md)
- [新版需求基线](bridge-prd.md)
- [飞书配置与排障](FEISHU.md)
- [旧菜单按钮诊断](button-diagnosis.md)
- [员工安装与升级指引](INSTALL_AGENT.md)
- [离线安装与分发](offline-install.md)
- [Copilot 会话能力](copilot-sessions.md)
- [运行时提示词](../prompt.md)
