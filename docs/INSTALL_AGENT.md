# 员工智能体安装指引（0.1.1）

本文件用于指导员工本机上的智能体协助安装 LarkBridge for Mac `0.1.1`。它不是开发任务书，不授权修改产品范围、PRD、代码、测试、脚本、依赖或他人的文件。

## 安装目标

在当前登录的普通用户 Mac 上安装用户级 LaunchAgent `com.larkbridge.mac`，并确认：

- 安装副本位于 `~/Library/Application Support/LarkBridgeMac/app`。
- 规范配置位于 `~/Library/Application Support/LarkBridgeMac/config.json`。
- 用户级 LaunchAgent 位于 `~/Library/LaunchAgents/com.larkbridge.mac.plist`。
- 日志目录位于 `~/Library/Logs/LarkBridgeMac`。
- 桥接只有一个运行实例。
- 配置、工作区、Copilot 登录前提和运行状态通过检查。
- 新装保持未绑定状态，等待本人在飞书私聊发送第一条有效消息完成自动绑定。

安装完成后，向员工交接安全、准确的使用说明。不要索取、展示、记录或转发任何秘密。

## 硬性禁止项

安装智能体严禁：

1. 读取、打印、复制、上传或提交 `config.json`、`--config` 源文件、`.env*`、密钥、证书或其他凭据内容。
2. 读取 macOS 钥匙串、浏览器 Cookie、Copilot 配置、Copilot 令牌或 GitHub 登录状态文件。
3. 要求员工在聊天、工单、日志或截图中发送 `appSecret`、`appId`、完整 `open_id`、Copilot 令牌或配置内容。
4. 使用 `sudo`、写入 `/Library` 或 `/System`、创建系统级 LaunchDaemon、修改全局 npm 或系统安全设置。
5. 修改源码、脚本、测试、依赖、锁文件、Git 历史、PRD 或其他人的文件。
6. 关闭 TLS 校验、放宽目录权限、改用未锁定依赖、运行原生编译或绕过安装器检查。
7. 修改桥接权限策略，绕过 `managedApprovalRequired`、沙箱绕过阻止或未授权文件回传拒绝，或添加 `--allow-all-tools`、`--yolo` 等额外参数。
8. 在未经员工明确要求时卸载、使用 `--purge`、删除工作区或清理用户文件。
9. 把桥接或本机 Copilot 描述为 Office/图片解析器。桥接没有内置 Office/图片解析，完整 Agent 能否处理取决于本机 Copilot CLI 和已授权工具。
10. 复述已经暴露的凭据。发现真实 `appSecret` 等进入聊天、代码或工单时，立即停止安装并提醒员工在开发者后台重置或撤销授权。

## 第一步：确认分发介质与运行前提

先由员工确认使用哪一种介质：

- **离线 macOS ZIP**：本版选定的最终用户分发方式，由打包工具按架构生成，包内带 Node、锁定生产依赖和独立 Copilot CLI，源码仓库不存放大包。安装入口和具体命令只在打包产物落盘并确认后使用。不要自行拼接 ZIP、手工复制 Node 或用 npm 在线替代离线包。
- **源码仓库安装**：开发或内部联调使用，目标 Mac 需要已有 Node、npm 和已登录的本地 Copilot CLI。

离线包的入口、校验、覆盖升级和失败回退以 [离线安装与分发](offline-install.md) 与最终打包交付为准。DMG 和 PKG 目前只有方案，不能当作已交付安装包。

源码安装前运行不含秘密的检查：

```bash
sw_vers
node -v
copilot --version
```

判定条件：

- 源码安装时 Node.js 必须为 `22.12.0` 或更高版本。
- 必须找到正式 GitHub Copilot CLI，运行时支持项目要求的协议 4。安装器和状态命令会执行协议与登录探测。
- 员工应已通过正式 CLI 完成本机持久登录，不依赖临时 shell 环境变量中的令牌。
- Copilot 使用本机 CLI 当前模型、推理参数、配置、工具和可用性。安装智能体不得固定、替换或猜测模型，也不得通过改全局配置绕过模型不可用。
- 离线 ZIP 不得因为包内附带运行时，就绕过 Copilot 登录和协议检查。

若 Copilot CLI 缺失、未登录或协议不兼容，停止安装并向员工提供官方链接，不读取登录状态文件。源码环境的官方安装命令是：

```bash
npm install -g @github/copilot
```

官方链接：

- <https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli>
- <https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli>
- <https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference>

## 第二步：由员工完成 Copilot 持久登录

员工尚未登录时，由本人运行：

```bash
copilot login
```

也可启动 `copilot` 后执行 `/login`，按浏览器或设备码流程完成授权。安装智能体不得代替员工收集令牌，也不得导出或转述登录凭据。

LarkBridge 配置、状态、日志和 plist 均不得保存 Copilot 令牌。

## 第三步：准备飞书应用与安全配置

由 IT 或员工按 [飞书配置](FEISHU.md) 准备独立企业自建应用。开始安装前确认：

- 已开启机器人能力，并准备好 `appId`、以隐藏输入方式提供的 `appSecret`。
- 首次绑定前，应用可用范围只包含预期本人。
- 长连接至少准备 `im.message.receive_v1`。需要点击 `/sessions` 卡片按钮时，再由有权限人员添加 `card.action.trigger`。
- 菜单采用**可切换菜单**，两个**发送文字**项分别为 `/new` 和 `/sessions`。不要继续配置旧 `application.bot.menu_v6` 推送事件。
- 权限、事件、菜单和可用范围已创建版本、发布并经管理员审核。
- 专用工作区路径已经确定。开启工作区时使用绝对路径，建议为专用 `~/LarkBridgeWorkspace`；关闭工作区时使用应用数据目录下的私有默认目录。
- 该 Mac 是受信任的专用设备或受限账户，并已接受完整本机 Agent 权限、自动批准多数请求和提示注入风险。

新装不需要本人 `open_id`。`allowedOpenIds` 应省略或为空数组，由首位有效私聊自动绑定。只有沿用旧配置时才保留同一个应用下的本人单值 `allowedOpenIds`。安装智能体不得要求员工为了新装额外查询或发送 `open_id`。

智能体可确认规范配置是否存在，或确认员工是否提供 `--config` 的本地绝对路径，但不得打开、搜索、打印或转述配置内容。

## 第四步：运行安装器

### 使用离线 ZIP 时

本版生成器已落盘，`0.1.1` 的真实 ZIP 位于 `artifacts/offline/` 时可直接按 [离线安装与分发](offline-install.md) 分发。先确认介质来源、目标架构和版本属于 `0.1.1`，再核对 `lark-bridge-mac-0.1.1-macos-<arch>.zip.sha256`。目标 Mac 上使用 `ditto` 解包，进入 `LarkBridge/` 后校验 `SHA256SUMS`，再运行或双击 `安装.command`。不要自行拼接 ZIP、替换包内运行时或让员工安装未确认的入口。

### 使用源码仓库时

在 `lark_bridge_mac` 仓库根目录，由智能体代开终端：

```bash
./scripts/install-mac.sh --terminal
```

员工已在本人终端时也可运行：

```bash
./scripts/install-mac.sh
```

安装器会在询问飞书配置前检查 Copilot CLI 协议和登录状态。未登录时会提示运行 `copilot login` 并退出。首次交互配置依次询问：

1. Copilot CLI 路径，标准位置可留空自动探测。
2. 飞书 `appId`。
3. 隐藏输入的飞书 `appSecret`。
4. 是否使用指定 Copilot 工作区。回车或 `Y` 继续填写目录，`n` 使用私有默认目录。

新装不会询问本人 `open_id`。

IT 已通过安全渠道准备本地配置时，可由员工指定绝对路径：

```bash
./scripts/install-mac.sh --config /secure/local/config.json
```

要求：

- 不使用 `sudo`，安装器会拒绝 `root`。
- 不把 `appId`、`appSecret` 或配置内容放进额外命令行参数。
- 交互式秘密只由员工在可见终端中直接输入，智能体不得读取、记录或自动填充。
- `/secure/local/config.json` 仅作为示例路径传递，不读取或展示内容，也不位于仓库或工作区内。
- 只运行仓库提供的安装入口或已确认的离线入口，不手工复制秘密、不手写 plist、不绕过脚本。

规范配置已经存在且未传 `--config` 时，安装器默认保留现有配置并升级安装副本，不重新询问配置。

## 第五步：检查安装与绑定状态

在源码仓库目录或离线 ZIP 解包后的 `LarkBridge/` 目录运行：

```bash
./scripts/status-mac.sh
```

离线包的脚本会优先使用包内 Node。状态返回 `0` 为健康、`2` 为降级、`3` 为未安装、`1` 为参数或环境错误，并输出一行 JSON。

只向员工汇报安全字段：

- 已安装或未安装、安装版本。
- LaunchAgent 是否加载、是否单实例。
- Node 和 Copilot CLI 探测结果。
- Copilot 登录前提是否满足。
- 长连接在线状态和脱敏原因码。
- 配置、权限和工作区校验是否通过。
- 是否已完成首次私聊绑定，不输出完整 `open_id`。
- 日志目录是否有效。

不要把完整配置、消息正文、附件名、完整 `open_id`、原始错误堆栈或任何令牌放进回复。状态输出出现疑似秘密时，立即停止转述，只告知员工“状态输出包含敏感值，安装验证未通过”。

健康状态不代表真实飞书、真实 Copilot 推理和真实设备验收全部通过。真实联调由专人按 `0.1.1` 集成验收另行执行。

## 第六步：交接使用方式

安装和状态检查后，只向员工说明当前已验证行为：

- 首次绑定前，先确认飞书应用可用范围仅包含本人。本人进入机器人私聊发送第一条有效私聊消息，即完成自动绑定并持久化。不要让他人先发消息。
- 日常直接发送文字即可，不需要 `@` 或命令。只有当前绑定用户的本人私聊会处理。
- 飞书机器人自定义菜单使用可切换菜单的“发送文字”项：`/new` 新建会话，`/sessions` 按需发送会话卡片。该菜单不占输入框上方空间。卡片翻页、查看记录和继续需要 `card.action.trigger` 订阅。
- `/sessions` 仅显示当前桥接进程、当前绑定用户和当前工作区的会话。Bridge 重启后列表清空，旧卡片不会恢复。
- `/new` 会在后台总结旧会话并更新 config 同目录的用户记忆，最多 50 条，分为偏好、身份和习惯。身份仅来自用户主动说明的稳定角色、背景和身份，不从平台资料或模型推断补充。桥接同时建立并预连接新会话，总结失败不阻止新会话，总结内容不回传。
- 入站附件进入 `<workspace>/lark_file/msg-<随机>/<原文件名>`。当前不使用 Range，单文件必须小于 `100,000,000` 字节。旧 `inbox` 不迁移。
- 当前绑定用户可在同一轮通过自然语言要求回传多个本机常规文件。每个文件必须非空且不超过 `30,000,000` 字节。`/send` 用户命令已经取消。
- 每轮存在可靠 SDK 用量时，回复末尾自动显示一次 `本消息花费 <数值> credit`。没有可靠数据时不估算。
- 完整本机 Agent 可读取任意当前用户可读的本机常规文件、执行 shell 和访问网络，没有工作区隔离。桥接内置工具不解析 Office/图片，完整 Agent 是否调用本机工具处理取决于 CLI 和模型行为。
- 日志和状态命令不主动回显秘密，但完整 shell 仍可能读取当前用户文件。不要把秘密放入工作区、附件或对话。

## 兼容与升级处理

- 旧配置含一个本人 `allowedOpenIds` 时继续沿用，不要为了升级手工加入或删除身份值。
- 重复安装默认保留规范配置、工作区和旧 `inbox`。新附件只写 `lark_file`。
- 飞书后台菜单从旧推送事件改为可切换菜单“发送文字”。旧菜单故障交给 [旧菜单按钮链路诊断](button-diagnosis.md) 处理。
- 使用 `/sessions` 按钮前，确认 `card.action.trigger` 已作为长连接事件订阅并完成版本发布。
- 升级离线 ZIP 时按打包文档的覆盖流程和校验方式执行，不自行删除工作区、状态目录或记忆文件。当前 `--purge` 不包含 `config.json` 同目录的 `memory*.md`，需要清理用户记忆时另行确认。

## 失败处理

遇到失败时，只汇报：

- 失败发生在哪个安装或验证阶段。
- 安装器给出的脱敏错误类别。
- 员工或 IT 需要修复的具体前提。

禁止通过放宽权限、删除检查、关闭 TLS、修改脚本、读取凭据、安装未锁定依赖或手写状态来“修复”问题。超出安装边界时停止操作并交给员工或 IT。
