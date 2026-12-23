# 员工智能体安装与升级指引（0.1.2）

本文件用于指导员工本机上的 Codex、Copilot 等智能体协助安装 LarkBridge for Mac `0.1.2`，并把已有 `0.1.0` 用户升级到 `0.1.2`。它不是开发任务书，不授权修改产品范围、PRD、代码、测试、脚本、依赖或他人的文件。

## 一句话升级入口

员工在只有 `0.1.0` 旧目录或没有本地仓库的电脑上，对 Codex 或 Copilot 说下面一句话即可触发升级：

> 更新 Lark Bridge 到 0.1.2，先读取 https://github.com/disdrug/lark_bridge/blob/main/README.md 并严格按其中固定校验流程下载和打开 PKG，等我在系统安装器中确认完成后打开 `/Applications/LarkBridge.app` 一次，或改用 README 中面向本机 Agent 的普通用户 `install-mac.sh --upgrade` 与状态核验步骤，保留已有规范配置、工作区、绑定身份和 LaunchAgent，不要使用 `--purge`。

智能体应把“更新 Lark Bridge”解释为把当前用户升级到 `0.1.2`，不得解释为卸载、重置、清理配置或运行 `--purge`。即使本机存在 `0.1.0` 旧目录，也必须以 GitHub 线上当前仓库 README 为准：

1. 读取 `https://github.com/disdrug/lark_bridge/blob/main/README.md`，原样执行其中经固定 SHA-256 校验的 macOS 一键命令。不要依赖旧目录文档，不要自行拼接下载地址，不要把 `curl` 输出直接交给 shell，也不要改成 `--download-only`。
2. 一键命令只下载、校验并打开 macOS 系统安装器。员工必须在系统安装器中手动点击并完成系统要求的审批。智能体不得声称下载命令会自动安装或绕过 Gatekeeper。
3. 等待系统安装器真正完成。PKG 只安装 `/Applications/LarkBridge.app`。
4. 常规流程是打开 `/Applications/LarkBridge.app` 一次。已有规范配置会沿用原配置，无需重填；全新用户按提示初始化。
5. 对已有配置的老用户，本机 Agent 可用普通用户命令行等价步骤替代第 4 步：运行应用内 `install-mac.sh --upgrade`，成功后运行应用内 `status-mac.sh` 核验。打开应用一次和运行命令行等价步骤二选一，不要重复执行。员工也可以自行复制这一条升级命令。

## 安装目标

在当前登录的普通用户 Mac 上安装用户级 LaunchAgent `com.larkbridge.mac`，并确认：

- 使用 GitHub PKG 时，系统安装器把只读应用包安装到 `/Applications/LarkBridge.app`，真实载荷根目录为 `/Applications/LarkBridge.app/Contents/Resources/LarkBridge`。
- 用户域安装副本位于 `~/Library/Application Support/LarkBridgeMac/app`。
- 规范配置位于 `~/Library/Application Support/LarkBridgeMac/config.json`。
- 用户级 LaunchAgent 位于 `~/Library/LaunchAgents/com.larkbridge.mac.plist`。
- 日志目录位于 `~/Library/Logs/LarkBridgeMac`。
- 桥接只有一个运行实例。
- 配置、工作区、Copilot 登录前提和运行状态通过检查。
- 新装保持未绑定状态，等待本人在飞书私聊发送第一条有效消息完成自动绑定。已有 `0.1.0` 配置升级后继续沿用原应用、身份绑定、工作区和用户数据。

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
8. 升级过程中严禁执行卸载、`reset` 或 `--purge`，也不得删除工作区、用户记忆、状态、日志或用户文件。只有员工另行明确提出清理要求时，才可进入独立的确认与清理流程。
9. 把桥接或本机 Copilot 描述为 Office/图片解析器。桥接没有内置 Office/图片解析，完整 Agent 能否处理取决于本机 Copilot CLI 和已授权工具。
10. 复述已经暴露的凭据。发现真实 `appSecret` 等进入聊天、代码或工单时，立即停止安装并提醒员工在开发者后台重置或撤销授权。
11. 宣称下载命令会代替员工点击系统安装器、自动完成系统审批或绕过 Gatekeeper。系统安装器、管理员审批和组织设备策略必须由用户按正规流程处理。
12. 把已安装的 `0.1.0` 应用内旧脚本当作 `0.1.2` 升级载荷，或使用缺少 `src/config.js` 的 `0.1.2` ZIP/PKG。前者只能重复旧版行为；后者无法启动完整新版本。必须先取得修复并重新校验的 `0.1.2` 发布包，之后才可使用新版应用内脚本。
13. 以 root 身份运行应用、安装器脚本、状态脚本或 `--upgrade`。系统和用户域升级必须保持当前登录普通用户身份，不得通过 `sudo` 模拟员工身份。

## 第一步：确认分发介质与运行前提

先由员工确认使用哪一种介质：

- **GitHub 预发布 PKG（0.1.2 内测）**：从 [v0.1.2 预发布页](https://github.com/disdrug/lark_bridge/releases/tag/v0.1.2) 获取当前列出的 PKG 与校验文件；若资产尚未列出，请改用源码安装。已有 `0.1.0` 用户优先使用仓库 README 的固定 SHA-256 一键命令，或双击已核对来源和 SHA-256 的 `LarkBridge-0.1.2-macos-<arch>.pkg`。缺少 `src/config.js` 的早期候选包必须拒绝。系统安装器只把只读应用包安装到 `/Applications/LarkBridge.app`，仍须员工手动完成系统审批，PKG 不会自动切换用户域运行副本或 LaunchAgent。PKG 未签名、未公证，可能被 Gatekeeper 或公司设备策略拦截。
- **离线 macOS ZIP**：由打包工具按架构生成，包内带 Node、锁定生产依赖和 SDK，不携带 Copilot CLI，源码仓库不存放大包。优先从 `v0.1.2` 预发布页获取列出资产；若尚未列出，使用源码安装。缺少 `src/config.js` 或 `SHA256SUMS` 不匹配的包必须拒绝。不要自行拼接 ZIP、手工复制 Node 或用 npm 在线替代离线包。
- **源码仓库安装**：开发或内部联调使用，目标 Mac 需要已有 Node、npm 和已登录的本地 Copilot CLI。

PKG 的升级边界由本文件后续“升级处理”规定。离线 ZIP 的入口、校验、覆盖升级和失败回退以 [离线安装与分发](offline-install.md) 与最终打包交付为准。DMG 尚未交付。

安装前先运行不含秘密的检查：

```bash
sw_vers
node -v
copilot --version
```

判定条件：

- 用户已有且 `copilot --version` 正常的正式 CLI 直接复用，不重复安装。ZIP 与 PKG 只携带 Node、SDK 和生产依赖，不携带 Copilot CLI。
- 显式外部 `copilotPath` 严格生效；路径失效、启动失败或认证不满足时，安装提示修正或清除，不会静默改用其他路径。清除后只重新探测本机系统 `copilot`。
- 安装器在停止旧服务前检查当前 CLI 的可用性、协议和登录；任一检查失败时不得停止现有可用服务或破坏已有配置。
- 源码安装时 Node.js 必须为 `22.12.0` 或更高版本。PKG 与 ZIP 安装本身不要求预装 Node 或 npm。
- 运行时必须支持项目要求的协议 4，并由员工本人完成本机持久登录，不依赖临时 shell 环境变量中的令牌。
- Bridge 不写死默认模型，也不写 `model`、`reasoningEffort` 等会话覆盖。新建会话沿用系统 Copilot CLI、账号与当前配置解析出的默认模型，可能是 `auto` 或具体型号；恢复已有会话沿用该会话保存的模型选择。模型配置入口在本机 Copilot CLI，不在 LarkBridge `config.json`。安装智能体不得固定、替换或猜测模型，也不得通过改全局配置绕过模型不可用。

若 `copilot --version` 缺失，且本机已有 npm，由员工本人在普通用户环境运行唯一安装命令：

```bash
npm install -g @github/copilot
```

安装后单独运行 `copilot --version` 复核版本，再按第二步处理登录。不得使用 `sudo`，安装智能体不得代替员工修改全局 npm。npm 是该前置条件所需的现有工具，未对所有 Intel 版本完成实测，不承诺覆盖所有 Intel 版本兼容性。

GitHub 托管 Intel macOS 15 第 2 次构建的旧候选曾携带 `runtime/bin/copilot`，PKG 安装和随包 Node 启动成功，但 Copilot 启动报 `dyld: ... unsupported thread-local, larger than 4GB` 并以退出码 `134` 中止。个人 Mac 为 arm64 且系统 Copilot 可用，首次测试 `351/367` 的两类问题已在 `92e738d` 修复并复测通过；当前方案不再打包 Copilot CLI。个人 Mac 后续实测 `377/377` 通过，源码已更新到 `602a508`，与发行源 `2a8afdd` 的运行时源码一致。运行文件、服务状态与中文指令解析已核验，但尚未在飞书客户端真实点击菜单；源码核验不替代目标机真实 PKG 安装升级验收。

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
- 菜单采用**可切换菜单**，菜单名称直接填写“新建会话”“切换会话”，响应动作选择**发送文字消息**，无需另外填写发送内容。Bridge 将这两个纯文字菜单名分别按 `/new` 和 `/sessions` 处理。不要继续配置旧 `application.bot.menu_v6` 推送事件。
- 权限、事件、菜单和可用范围已创建版本、发布并经管理员审核。
- 专用工作区路径已经确定。开启工作区时使用绝对路径，建议为专用 `~/LarkBridgeWorkspace`；关闭工作区时使用应用数据目录下的私有默认目录。
- 该 Mac 是受信任的专用设备或受限账户，并已接受完整本机 Agent 权限、自动批准多数请求和提示注入风险。

新装不需要本人 `open_id`。`allowedOpenIds` 应省略或为空数组，由首位有效私聊自动绑定。只有沿用旧配置时才保留同一个应用下的本人单值 `allowedOpenIds`。安装智能体不得要求员工为了新装额外查询或发送 `open_id`。

智能体可确认规范配置是否存在，或确认员工是否提供 `--config` 的本地绝对路径，但不得打开、搜索、打印或转述配置内容。

## 第四步：运行安装器与升级

### 使用 GitHub 发布 PKG 时

已有 `0.1.0` 用户升级和全新用户安装都使用仓库 README 顶部的一键命令。若 `v0.1.2` 预发布页尚未列出资产，改用源码安装；不得用缺少 `src/config.js` 的早期候选包替代。智能体必须原样使用 README 中的固定 tag、URL、脚本 SHA-256 和 `shasum -a 256 -c -` 校验，不要自行拼接或简化命令。`download-pkg.sh` 会识别物理芯片、下载对应 PKG 和同名 `.pkg.sha256`、验证摘要并调用系统 `open`；下载或校验失败不会打开安装器。`--download-only` 只用于测试下载，不会升级。

已手动取得并核对来源与 SHA-256 的 `LarkBridge-0.1.2-macos-<arch>.pkg` 也可以直接在 Finder 双击。它和 README 一键命令最终都进入 macOS 系统安装器，不会绕过系统审批。

系统安装器打开后，智能体应等待员工手动点击并完成审批。PKG 只更新 `/Applications/LarkBridge.app`，不会自动替换用户域运行副本、规范配置或 LaunchAgent。系统安装器完成后：

- **常规流程**：打开 `/Applications/LarkBridge.app` 一次。已有有效规范配置会按现有启动入口自动 preserve，不重复填写；全新用户按提示完成初始化。智能体不得代填秘密。
- **Agent 命令行等价**：对已有规范配置的老用户，Agent 可用下面命令替代打开应用一次，成功后运行状态脚本核验。不要既打开应用又再次执行升级命令。

```bash
/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh --upgrade
```

该命令以当前普通用户运行，直接使用已安装的 `0.1.2` 应用载荷，更新用户运行副本与 LaunchAgent，不重复填写配置，并保留工作区、绑定身份、用户数据、记忆、状态和日志。成功后按“第五步”核验。员工可自行复制这一条升级命令。全新用户没有可升级配置，应打开应用初始化，不运行 `--upgrade`。

如果 `/Applications/LarkBridge.app` 仍是 `0.1.0`，运行旧脚本只会重复旧版，不能替代安装 `0.1.2` PKG。PKG 未签名、未公证，Gatekeeper 或公司策略拦截时必须停止并按组织流程处理。升级不得运行 `--uninstall`、`reset` 或 `--purge`。

### 使用离线 ZIP 时

`0.1.2` ZIP 应从 `v0.1.2` 预发布页或修复后重新构建的发布产物获取；若预发布页尚未列出资产，使用源码安装。先确认介质来源、目标架构和版本属于 `0.1.2`，再核对 `lark-bridge-mac-0.1.2-macos-<arch>.zip.sha256`。目标 Mac 上使用 `ditto` 解包，检查包内包含 `src/config.js`，进入 `LarkBridge/` 后校验 `SHA256SUMS`，再运行或双击 `安装.command`。缺文件或校验失败的包不得安装。不要自行拼接 ZIP、替换包内运行时或让员工安装未确认的入口。npm 只用于用户侧安装系统 Copilot CLI，不替代 ZIP/PKG 载荷。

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

## 第五步：检查安装、升级与绑定状态

PKG 升级先用只读 plist 检查系统应用版本，再运行已安装应用内的状态入口：

```bash
plutil -extract CFBundleShortVersionString raw -o - /Applications/LarkBridge.app/Contents/Info.plist
/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/status-mac.sh
```

系统安装器完成后，第一项应输出 `0.1.2`。在打开应用一次或运行 Agent 命令行等价步骤后，第二项应说明用户域安装版本、LaunchAgent 和运行状态。不要用旧版本应用内状态脚本判断新版用户域升级结果。

源码仓库或离线 ZIP 解包后的 `LarkBridge/` 目录继续运行：

```bash
./scripts/status-mac.sh
```

包内脚本会优先使用包内 Node。状态返回 `0` 为健康、`2` 为降级、`3` 为未安装、`1` 为参数或环境错误，并输出一行 JSON。

只向员工汇报安全字段：

- 系统应用版本，以及用户域已安装或未安装、安装版本。
- LaunchAgent 是否加载、是否单实例。
- Node 和 Copilot CLI 探测结果。
- Copilot 登录前提是否满足。
- 长连接在线状态和脱敏原因码。
- 配置、权限和工作区校验是否通过。
- 是否已完成首次私聊绑定，不输出完整 `open_id`。
- 日志目录是否有效。

不要把完整配置、消息正文、附件名、完整 `open_id`、原始错误堆栈或任何令牌放进回复。状态输出出现疑似秘密时，立即停止转述，只告知员工“状态输出包含敏感值，安装验证未通过”。

健康状态不代表真实飞书、真实 Copilot 推理和真实设备验收全部通过。真实联调由专人按 `0.1.2` 集成验收另行执行。

## 第六步：交接使用方式

安装和状态检查后，只向员工说明当前已验证行为：

- 首次绑定前，先确认飞书应用可用范围仅包含本人。本人进入机器人私聊发送第一条有效私聊消息，即完成自动绑定并持久化。不要让他人先发消息。
- 日常直接发送文字即可，不需要 `@` 或命令。只有当前绑定用户的本人私聊会处理。
- 飞书机器人自定义菜单使用可切换菜单：菜单名称为“新建会话”“切换会话”，响应动作选择“发送文字消息”，分别等效于 `/new` 和 `/sessions`。该菜单不占输入框上方空间。卡片翻页、查看记录和继续需要 `card.action.trigger` 订阅。
- `/sessions` 仅显示当前桥接进程、当前绑定用户和当前工作区的会话。Bridge 重启后列表清空，旧卡片不会恢复。
- `/new` 会在后台总结旧会话并更新 config 同目录的用户记忆，最多 50 条，分为偏好、身份和习惯。身份仅来自用户主动说明的稳定角色、背景和身份，不从平台资料或模型推断补充。桥接同时建立并预连接新会话，总结失败不阻止新会话，总结内容不回传。
- 入站附件进入 `<workspace>/lark_file/msg-<随机>/<原文件名>`。当前不使用 Range，单文件必须小于 `100,000,000` 字节。旧 `inbox` 不迁移。
- 当前绑定用户可在同一轮通过自然语言要求回传多个本机常规文件。每个文件必须非空且不超过 `30,000,000` 字节。`/send` 用户命令已经取消。
- 每轮存在可靠 SDK 用量时，回复末尾自动显示一次 `本消息花费 <数值> credit`。没有可靠数据时不估算。
- 完整本机 Agent 可读取任意当前用户可读的本机常规文件、执行 shell 和访问网络，没有工作区隔离。桥接内置工具不解析 Office/图片，完整 Agent 是否调用本机工具处理取决于 CLI 和模型行为。
- 日志和状态命令不主动回显秘密，但完整 shell 仍可能读取当前用户文件。不要把秘密放入工作区、附件或对话。

## 兼容与升级处理

- 旧配置含一个本人 `allowedOpenIds` 时继续沿用。升级不得为了身份迁移手工增加、删除或改写绑定值。
- 缺少 `src/config.js` 的 `0.1.2` ZIP/PKG 是已废弃候选，不得安装、升级或作为回退包使用；只能使用修复后重新构建并校验的包。
- 从 `0.1.0` 升级到 `0.1.2` 时，一键命令和双击已校验 PKG 都只安装 `/Applications/LarkBridge.app`，不会自动切换用户域运行副本或 LaunchAgent。
- 系统安装完成后，常规流程是打开应用一次。已有规范配置会沿用，全新用户按提示初始化。已有配置的 Agent 可用普通用户 `install-mac.sh --upgrade` 与状态核验作为等价步骤，二者择一。
- 升级会保留规范配置、工作区、绑定身份、用户数据、状态、记忆、日志和 LaunchAgent。旧 `inbox` 不迁移，新附件只写 `lark_file`。
- 用户域升级只能在确认 `/Applications/LarkBridge.app` 已是 `0.1.2` 后执行。不能用 `0.1.0` 应用内脚本升级到 `0.1.2`，也不能把 PKG 安装当作已经完成用户域升级。
- 旧安装或新版预检失败时不得停止现有服务。升级必须先验证外部或系统 Copilot CLI 的可用性、协议和登录，再切换用户域副本与 LaunchAgent。
- 升级严禁 `--uninstall`、`reset` 和 `--purge`。`--purge` 会删除规范配置、状态和运行数据，不属于升级步骤，也不是签名或 Gatekeeper 拦截的修复方法。
- PKG 未签名、未公证。不得修改隔离属性、关闭 Gatekeeper、放宽 TLS、使用 `sudo` 或绕开组织设备策略。系统安全拦截必须由员工或 IT 按正规策略处理。
- 飞书后台菜单从旧推送事件改为可切换菜单的“发送文字消息”响应动作。旧菜单故障交给 [旧菜单按钮链路诊断](button-diagnosis.md) 处理。
- 使用 `/sessions` 按钮前，确认 `card.action.trigger` 已作为长连接事件订阅并完成版本发布。
- 升级离线 ZIP 时按打包文档的覆盖流程和校验方式执行，不自行删除工作区、状态目录或记忆文件。

## 失败处理

遇到失败时，只汇报：

- 失败发生在哪个安装或验证阶段。
- 安装器给出的脱敏错误类别。
- 员工或 IT 需要修复的具体前提。

禁止通过放宽权限、删除检查、关闭 TLS、修改脚本、读取凭据、安装未锁定依赖或手写状态来“修复”问题。升级失败时也不得卸载重装、删除配置、清理工作区或运行 `--purge`。超出安装边界时停止操作并交给员工或 IT。

Gatekeeper 或公司设备策略拦截属于系统审批边界。只汇报被拦截和需要组织处理的提示，不尝试清除隔离属性、关闭安全功能或使用 `sudo` 强制安装。

系统安装器完成后，已有配置用户打开应用一次，或由 Agent 使用普通用户 `install-mac.sh --upgrade` 与状态核验作为等价步骤，二者择一。如果应用仍为 `0.1.0`，返回新版 PKG 安装步骤。全新用户打开应用按提示初始化。
