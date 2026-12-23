# LarkBridge for Mac 0.1.2（本地 Agent 定制版）

LarkBridge for Mac 是一个 macOS 用户级桥接程序。它通过飞书企业自建应用的长连接接收本人私聊，把消息交给当前 Mac 上已经安装并登录的 GitHub Copilot CLI，并把结果、附件和用量信息返回飞书。

## v0.1.2 内测：下载并打开 PKG

> **v0.1.2 内测预发布已发布。** GitHub Actions [#6](https://github.com/disdrug/lark_bridge/actions/runs/51440225533) 已从提交 `2a8afdd315b0cffb5eaeb4bc1afd38eceac21108` 发布 arm64 与 x64 PKG。Release 为未签名、未公证的预发布，未标记 Latest。请从 [GitHub v0.1.2 预发布页](https://github.com/disdrug/lark_bridge/releases/tag/v0.1.2) 下载；早期缺少 `src/config.js` 的候选包不可安装、升级或分发。

在 macOS“终端”中原样执行下面这一条命令。命令先下载固定 tag `v0.1.2` 的发布资产 `download-pkg.sh`，核对 README 固定的脚本 SHA-256，只有校验通过才执行。脚本会精确识别物理芯片（包括 Rosetta 下选择 arm64），从固定 GitHub 预发布地址下载对应 PKG 与同名 `.pkg.sha256`，严格校验 PKG 的 SHA-256 后打开 macOS 系统安装器；下载或校验失败时不会打开。

```bash
( set -eu; tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/larkbridge-download.XXXXXX")"; trap 'rm -rf "$tmp_dir"' 0 1 2 15; curl -q -fsSL --proto '=https' --proto-redir '=https' --max-redirs 5 --connect-timeout 20 -o "$tmp_dir/download-pkg.sh" https://github.com/disdrug/lark_bridge/releases/download/v0.1.2/download-pkg.sh; printf '%s  %s\n' 'adabeb983478f4857cccf25d4217be51235a4faf583dc0e445064c7e5301fb7a' "$tmp_dir/download-pkg.sh" | shasum -a 256 -c -; sh "$tmp_dir/download-pkg.sh" )
```

仅测试下载和 SHA-256 校验、不打开安装器时，把命令末尾的 `sh "$tmp_dir/download-pkg.sh"` 改为 `sh "$tmp_dir/download-pkg.sh" --download-only` 后执行。

PKG 只通过 macOS 系统安装器安装只读应用 `/Applications/LarkBridge.app`。系统安装完成后，常规流程是打开 `/Applications/LarkBridge.app` 一次：已有规范配置会按现有流程沿用并更新用户域运行副本与 LaunchAgent，无需重填；全新用户按提示完成初始化。新装未配置固定 `open_id` 时，由本人发送第一条有效私聊消息完成首次绑定。

### 从 0.1.0 升级或让 Codex/Copilot 代为升级

下面这句话包含 GitHub 线上当前仓库 README 地址，适用于本机只有 `0.1.0` 旧目录或没有本地仓库的 Codex/Copilot。在电脑上的 Codex 或 Copilot 说：

> 更新 Lark Bridge 到 0.1.2，先读取 https://github.com/disdrug/lark_bridge/blob/main/README.md 并严格按其中固定校验流程下载和打开 PKG，等我在系统安装器中确认完成后打开 `/Applications/LarkBridge.app` 一次，或改用 README 中面向本机 Agent 的普通用户 `install-mac.sh --upgrade` 与状态核验步骤，保留已有规范配置、工作区、绑定身份和 LaunchAgent，不要使用 `--purge`。

智能体必须读取上述线上 README，不能依据 `0.1.0` 旧目录中的过时说明自行升级。修复前生成的候选包和旧版本安装包不能代替 `0.1.2` 预发布页中的有效资产；若预发布页尚未列出资产，请改用源码安装。上方一键命令只负责下载、校验并打开 PKG，系统审批仍由用户在 macOS 系统安装器中手动确认。

系统安装完成后，常规流程只需打开 `/Applications/LarkBridge.app` 一次。已有规范配置会自动沿用，不重复填写；全新用户按提示初始化。对已有配置的老用户，本机 Agent 的命令行等价步骤是：

```bash
/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh --upgrade
```

该命令使用已安装的新版应用载荷，更新当前用户的运行副本和 LaunchAgent，保留规范配置、工作区、身份绑定和用户数据。它是“打开应用一次”的替代路径，不需要两者都做。员工也可以自行复制这一次命令。所有命令均不使用 `sudo`，不静默执行系统安装，也不绕开 Gatekeeper 或企业设备策略。已核对来源和 SHA-256 的 PKG 也可以直接双击，安装后的流程相同。

> **未签名内测警示**：`v0.1.2` PKG 未签名、未公证，可能被 Gatekeeper 或公司设备策略拦截。脚本不使用 `sudo`、不修改隔离属性、不绕过系统安全检查，也不保证全自动完成安装。请按组织设备策略处理，不要自行关闭系统安全功能。

> **本地 Agent 模式风险说明**：飞书本人私聊会被视同本人在 Mac 前给 Copilot 的指令。Copilot 使用本机 Copilot CLI 当前的模型、工具、指令、skills、MCP、代理、hooks、插件、记忆和配置发现能力，并可通过完整 shell 读取本机常规文件。除企业托管审批、沙箱绕过请求和未授权文件回传外，权限请求会自动批准。它没有操作系统级工作区隔离，只能在受信任的专用 Mac、受限账户和获批数据范围内使用。
>
> 本版是 `0.1.2`。真实 Mac 登录生命周期、真实飞书租户、签名公证安装包和离线介质仍须按对应设备验收，未验证的能力不作产品承诺。

## 核心边界

- **一人一应用一 Mac 一实例**：每位员工使用独立的企业自建应用。不要共享 `appId`、`appSecret`，也不要在多台 Mac 上同时运行同一个应用。
- **新装自动绑定本人**：新装不再要求填写本人 `open_id`。首次绑定前，应用可用范围应仅包含本人，并由本人发送第一条有效私聊消息。桥接会把该发送者绑定为当前应用唯一用户并立即持久化。群聊、机器人消息、无效消息和旧菜单事件不能触发绑定。
- **旧配置继续兼容**：旧配置中的单值 `allowedOpenIds` 仍固定为该本人 `open_id`，不会被后续消息重新绑定。省略 `allowedOpenIds` 或填写空数组时启用首次私聊自动绑定。
- **仅绑定用户私聊**：绑定完成后，只有当前绑定用户的私聊文字、图片和普通文件进入任务队列。群聊、其他用户、机器人消息和未授权会话不会调用 Copilot，也不会下载附件。
- **可切换菜单**：在飞书“机器人自定义菜单”中选择**可切换菜单**，菜单名称直接填写“新建会话”和“切换会话”，响应动作选择**发送文字消息**，无需另外填写发送内容。Bridge 会把这两个纯文字菜单名分别按 `/new` 和 `/sessions` 处理。该模式不占用输入框上方空间，不需要旧菜单事件 `application.bot.menu_v6`。
- **会话按需查看**：`/sessions` 只在请求时发送单张卡片，可翻页、查看会话记录并继续指定会话。列表仅包含本次桥接进程内、当前绑定用户和当前工作区的会话，不会扫描本机其他 Copilot 历史。进程重启后列表清空，旧卡片不能静默恢复其他会话。
- **无入站端口**：飞书消息和卡片回传交互均通过出站长连接接收，Mac 不开放公网或局域网监听端口。普通菜单发文字只需 `im.message.receive_v1`；点击会话卡片按钮还需另行订阅“卡片回传交互 `card.action.trigger`”。
- **本机 Agent 权限**：桥接会话开启 `enableConfigDiscovery`，不设置工具白名单。Copilot 可使用本机 CLI 提供的全部工具与配置，并可直接读取、处理和回传当前用户有权读取的本机常规文件。工作区只是默认启动目录，不能限制 Copilot 访问工作区外文件。
- **文件传输边界**：`lark_file` 只接收飞书入站附件，新附件保存在 `<workspace>/lark_file/msg-<随机>/<原文件名>`。原有 `inbox` 和其他文件不迁移、不覆盖、不删除。入站下载当前不使用 Range，单文件必须小于 `100,000,000` 字节。出站可在同一轮回传多个用户选定且 Copilot 可读的普通文件，单文件必须非空且不超过 `30,000,000` 字节。
- **用户命令**：`/new` 和 `/sessions` 由桥接直接处理；整条纯文字为“新建会话”或“切换会话”时也分别复用同一处理，包含这些词的自然语言句子仍交给模型。`/send` 用户命令已取消，不再由桥接直接解析并发送文件。需要回传时，直接使用自然语言说明目标文件，例如“把刚才生成的两个 PDF 发给我”。
- **提示词与用量**：`prompt.md` 是随安装副本分发的 UTF-8 运行时资源，沿用简洁、直接的本地 Agent 协作风格。每轮仅当 SDK 提供可靠且可归因的用量时，最终回复末尾自动显示一次 `本消息花费 <数值> credit`。缺少可靠数据时不显示估算数字。
- **会话记忆**：存在旧会话时，`/new` 会在后台请求 Copilot 总结旧会话并更新配置目录旁的用户记忆，最多保留 50 条，分为偏好、身份和习惯。身份指用户主动说明的稳定角色、背景、身份，不由桥接从平台资料或模型推断补充。新会话建立和预连接不等待总结完成，总结失败保留上一成功版本，总结内容不回传飞书。
- **凭证边界**：`appSecret` 不写入命令行参数、plist、日志或提示词。Copilot 以当前 macOS 用户身份运行，拥有完整本机工具权限，无法充当秘密隔离沙箱。请保护 `config.json` 权限，不要把秘密放入对话或附件。

## 运行前提

1. 当前登录用户的 macOS 桌面会话可用，Mac 能访问飞书、GitHub Copilot 和模型服务所需网络端点。
2. 从源码安装时，Node.js 必须为 `22.12.0` 或更高版本。离线 ZIP 随包携带运行时，目标 Mac 不需要预装 Node。
3. 优先复用本机已安装并持久登录的正式 GitHub Copilot CLI，运行时支持协议 4。ZIP 与 PKG 只携带 Node、SDK 和生产依赖，不携带 Copilot CLI。Bridge 不提供固定默认型号，也不写入 `model` 或 `inference` 会话覆盖：新建会话沿用本机 Copilot CLI、账号与当前配置解析出的默认模型，可能是 `auto`，也可能是某个具体型号；恢复已有会话时沿用该会话保存的模型选择。模型配置入口在本机 Copilot CLI，不在 LarkBridge `config.json`。
4. 已准备独立的企业自建应用机器人、应用权限、长连接事件和可用范围。
5. 新装未绑定 `open_id` 时，飞书应用可用范围先只保留本人，避免首位有效私聊被其他人占用。

官方文档：

- [安装或更新 GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli)
- [认证 GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli)
- [Copilot CLI 命令参考](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)

### Copilot CLI 前提与安装

用户已有且 `copilot --version` 正常的正式 CLI 直接复用。显式外部 `copilotPath` 严格生效，失效时提示修正或清除；未显式配置时只自动探测本机系统 `copilot`。ZIP 与 PKG 不再内置 Copilot CLI。选中的路径会写入用户配置与 LaunchAgent，并在停止旧服务前完成可用性、协议和登录检查；检查失败不得停止正在运行的旧服务。

缺少 CLI 且本机已有 npm 时，由员工本人在普通用户环境运行唯一安装命令：

```bash
npm install -g @github/copilot
```

安装后单独运行 `copilot --version` 复核版本；尚未登录时再运行 `copilot login`。完成后重新打开 `/Applications/LarkBridge.app`，源码仓库或解包目录重新运行 `./scripts/install-mac.sh`。不要使用 `sudo`。该命令依赖目标 Mac 已安装 npm，未对所有 Intel 版本完成实测，不承诺覆盖所有 Intel 版本兼容性。

GitHub 托管 Intel macOS 15 第 2 次构建的旧候选曾包含 `runtime/bin/copilot`，PKG 安装和随包 Node 启动成功，但 Copilot 启动报 `dyld: ... unsupported thread-local, larger than 4GB`，退出码 `134`。个人 Mac 为 arm64 且系统 Copilot 可用，首次测试为 `351/367`，其中 14 项为临时目录路径别名、2 项为真实 Copilot 干扰，已在 `92e738d` 修复并复测通过；当前方案不再打包 Copilot CLI。个人 Mac 上后续实测 `377/377` 通过，源码已更新到 `602a508`。`602a508` 与发行源 `2a8afdd` 的运行时源码一致，`2a8afdd` 额外完成打包与发布校验修复；运行文件、服务状态和中文指令解析已核验，但尚未在飞书客户端真实点击菜单。源码核验不替代目标机真实 PKG 安装升级验收。

## v0.1.2 发布说明与分发资产

`v0.1.2` 已作为首个内测预发布 tag 发布，发行源为 `2a8afdd315b0cffb5eaeb4bc1afd38eceac21108`，固定发布基地址为 `https://github.com/disdrug/lark_bridge/releases/download/v0.1.2/`。该 Release 是未签名、未公证的 prerelease，不是 Latest，包含以下 5 项资产，文件名严格区分大小写：

```text
download-pkg.sh
LarkBridge-0.1.2-macos-arm64.pkg
LarkBridge-0.1.2-macos-arm64.pkg.sha256
LarkBridge-0.1.2-macos-x64.pkg
LarkBridge-0.1.2-macos-x64.pkg.sha256
```

发布说明：

- **安装目标**：PKG 只把只读应用包装入 `/Applications/LarkBridge.app`，真实载荷根目录为 `/Applications/LarkBridge.app/Contents/Resources/LarkBridge`，其中包含升级入口和状态脚本。系统安装完成后，常规流程是打开应用一次。已有规范配置会沿用原配置并更新用户域运行副本与 LaunchAgent，全新用户按提示初始化。PKG 只携带随包 Node、SDK 和生产依赖，不包含 Copilot CLI。PKG 安装本身不需要 Node、npm、`jq` 或 `sudo`；Copilot CLI 是独立前置条件，用户已有可用 CLI 时直接复用，缺少时需在已有 npm 的普通用户环境执行 `npm install -g @github/copilot`。
- **首次身份绑定**：新装配置省略 `allowedOpenIds` 或填写空数组时，由本人发送第一条有效私聊消息绑定当前飞书应用；既有单值 `allowedOpenIds` 继续沿用，重复安装保留规范配置。
- **平台匹配**：`download-pkg.sh` 原生 `arm64` 与 Intel `x64` 分别下载同名架构包；`x86_64` 进程通过 Rosetta 运行时识别为物理 Apple Silicon 并选择 `arm64`，避免误装 Intel 包。
- **下载边界**：脚本只接受 HTTPS 与受信任 GitHub 发布地址，限制重定向次数并检查最终地址和 HTTP 状态；PKG 及其同名 `.pkg.sha256` 均下载到随机临时目录，文件名、格式或摘要任一不匹配都不打开。
- **安全边界**：`v0.1.2` PKG 未签名、未公证。脚本只调用系统 `open` 交给 macOS 安装器，不静默执行 `installer`，不使用 `sudo`，不修改隔离属性，不绕过 Gatekeeper 或企业设备策略。
- **同名校验**：校验通过后才在 `~/Downloads/` 原子占位并保存；已有同名文件或符号链接不会被覆盖，自动使用 `-1`、`-2` 等后缀。
- **脚本完整性**：README 上方固定了 `scripts/download-pkg.sh` 的 SHA-256，更新脚本时必须同步更新摘要。离线 mock 回归命令为 `sh test/download-pkg.test.sh`，不访问网络，也不依赖 Node、npm 或 `jq`。

本版同时保留以下分发路径：

- **离线 macOS ZIP**：由打包生成器按 Apple Silicon 与 Intel 架构生成。ZIP 携带 Node、锁定生产依赖和 SDK，不携带 Copilot CLI。目标机安装载荷时不需要 npm，但运行前仍须有可用的系统 Copilot CLI；缺少时由用户在已有 npm 的环境执行唯一安装命令。源码仓库不存放大包，`artifacts/offline/` 已被 Git 忽略。
- **源码仓库安装**：面向开发、联调和内部源码分发。目标 Mac 需要已有 Node、npm 和已登录的 Copilot CLI，安装阶段按 `package-lock.json` 准备生产依赖。

在具备官方资产缓存或可联网下载固定来源的开发机上生成离线 ZIP：

```bash
npm run build:offline -- --arch all
```

也可以把 `--arch all` 改为 `--arch arm64` 或 `--arch x64`。生成器写入：

```text
artifacts/offline/lark-bridge-mac-0.1.2-macos-arm64.zip
artifacts/offline/lark-bridge-mac-0.1.2-macos-x64.zip
artifacts/offline/lark-bridge-mac-0.1.2-macos-<arch>.zip.sha256
```

目标 Mac 应核对 ZIP 校验值，按 [离线安装与分发](docs/offline-install.md) 解包到 `LarkBridge/`，校验根目录 `SHA256SUMS`，再运行或双击 `安装.command`：

```bash
ditto -x -k lark-bridge-mac-0.1.2-macos-arm64.zip .
cd LarkBridge
shasum -a 256 -c SHA256SUMS
./安装.command
# 或在 Finder 中双击“安装.command”
```

Intel ZIP 把文件名中的 `arm64` 换成 `x64`。安装后的状态和卸载使用解包目录中的 `./scripts/status-mac.sh` 与 `./scripts/uninstall-mac.sh`。离线包仍需要网络完成 Copilot 登录、飞书长连接和模型调用。DMG 尚未交付。

## 安装

### 源码仓库安装

进入 IT 提供并核对过的 `lark_bridge_mac` 仓库目录，使用统一入口：

```bash
./scripts/install-mac.sh
```

首次安装且规范配置不存在时，安装器依次完成：

1. 询问 Copilot CLI 路径，标准位置可留空自动探测。
2. 检查 Copilot CLI 协议和持久登录状态。未登录时提示先运行 `copilot login` 并退出。
3. 询问飞书 `appId`、隐藏输入的 `appSecret` 和工作区选项。新装不再询问本人 `open_id`。
4. 默认使用指定专用工作区。回答 `n` 时使用 `~/Library/Application Support/LarkBridgeMac/workspace`。
5. 准备自包含安装副本、启动用户级 LaunchAgent 并检查单实例状态。

由智能体代开终端运行安装时使用：

```bash
./scripts/install-mac.sh --terminal
```

安装成功后窗口自动关闭，失败时保留窗口并显示脱敏错误。

如果 IT 已通过安全渠道准备本地配置，可使用绝对路径预配安装：

```bash
./scripts/install-mac.sh --config /secure/local/config.json
```

不要把真实 `appId`、`appSecret`、配置文件内容、Copilot 令牌或完整 `open_id` 发到聊天、工单、日志或仓库。`--config` 路径只交给安装器读取，不应位于仓库或工作区内。

安装仅支持 macOS 当前普通用户，拒绝 `root`，不写系统目录，不使用 `sudo`。安装器以锁文件执行 `npm ci --omit=dev --ignore-scripts --no-audit --no-fund`，准备运行时副本后写入用户级 LaunchAgent。已存在的规范配置默认保留，重复安装或升级不会重新询问配置。

### 配置文件

规范位置是：

```text
~/Library/Application Support/LarkBridgeMac/config.json
```

新装配置不再包含本人 `open_id`：

```json
{
  "appId": "<app-id>",
  "appSecret": "<app-secret>",
  "workspaceEnabled": true,
  "workspace": "/Users/<user>/LarkBridgeWorkspace",
  "copilotPath": "/Users/<user>/.local/bin/copilot"
}
```

约束如下：

- `appId`、`appSecret` 必填，不接受未知字段或占位值。
- `allowedOpenIds` 可省略或为空数组。省略时，第一位有效私聊发送者自动绑定。旧配置仍可保留一个 `["ou_..."]` 值，继续使用固定本人身份。
- `workspaceEnabled` 可省略，旧配置默认按 `true` 处理。
- 开启工作区时 `workspace` 必填，是 Copilot 默认工作目录，也是 `<workspace>/lark_file/` 父目录。它不再强制承载输出产物。
- `workspaceEnabled: false` 时不得填写 `workspace`，运行时改用 `~/Library/Application Support/LarkBridgeMac/workspace`。
- `workspace` 必须是绝对路径，不能是文件系统根目录 `/`。安装器会创建缺失目录，已有目录必须真实可写。
- `copilotPath` 是可选的 Copilot CLI 绝对路径。显式配置后严格生效，失效时须修正或清除；清除后才会重新自动探测本机系统 `copilot`。
- 配置目录权限应为 `0700`，`config.json` 权限应为 `0600`，配置文件不得是符号链接或硬链接。
- 本地配置、密钥、证书、状态、日志、依赖目录和运行数据不得提交到 Git。

## 飞书侧准备

完整步骤、官方链接、权限 JSON、长连接顺序、发布审核和排障见 [飞书企业自建应用配置与灰度排障](docs/FEISHU.md)。

要点如下：

- 使用“企业自建应用 + 机器人能力 + 应用机器人”，不要使用群内 Webhook 自定义机器人。
- 运行时申请 5 项应用身份 Scope：`im:message.p2p_msg:readonly`、`im:message:send_as_bot`、`im:message:readonly`、`im:resource`、`cardkit:card:write`。菜单响应动作“发送文字消息”不增加菜单权限。
- 长连接至少订阅 `im.message.receive_v1`。要点击 `/sessions` 卡片中的翻页、查看记录和继续按钮，必须独立订阅“卡片回传交互 `card.action.trigger`”。
- 在机器人自定义菜单中选择**可切换菜单**，菜单名称直接填写“新建会话”和“切换会话”，响应动作选择**发送文字消息**，无需另外填写发送内容。该模式不占输入框上方空间，也不依赖 `application.bot.menu_v6`。
- 权限、事件、菜单或可用范围发生变化后，需要创建应用版本、发布并经企业管理员审核。发布后以目标客户端实际生效状态为准。
- 旧推送事件悬浮菜单的故障排查与历史证据见 [旧菜单按钮链路诊断](docs/button-diagnosis.md)。新装不应再按旧事件键配置菜单。

## 用户级安装位置

| 用途 | 路径 |
| --- | --- |
| 规范配置 | `~/Library/Application Support/LarkBridgeMac/config.json` |
| 用户记忆 | 与 `config.json` 同目录，最多 50 条 |
| 自动绑定与去重状态 | `~/Library/Application Support/LarkBridgeMac/state` |
| 自包含程序副本 | `~/Library/Application Support/LarkBridgeMac/app` |
| 锁和临时运行数据 | `~/Library/Application Support/LarkBridgeMac/runtime` |
| 脱敏运维日志 | `~/Library/Logs/LarkBridgeMac` |
| LaunchAgent | `~/Library/LaunchAgents/com.larkbridge.mac.plist` |
| 默认工作区 | `~/Library/Application Support/LarkBridgeMac/workspace` |
| 用户指定工作区示例 | `~/LarkBridgeWorkspace` |
| 新入站附件 | `<workspace>/lark_file/msg-<随机>/<原文件名>` |
| 旧版入站附件 | `<workspace>/inbox/...`，保持原位，不自动迁移 |

LaunchAgent 标签为 `com.larkbridge.mac`。安装器会加载并启动它，当前用户登录图形桌面后自动启动。异常退出会按系统策略节流重启，正常停止不会被重新拉起。真实登录、重启和单实例状态仍应通过状态命令及 Mac 验收确认。

## 日常使用

### 普通对话

打开与机器人的本人私聊，直接发送文字即可提交任务，不需要 `@`，也不需要额外命令。桥接以流式卡片呈现结果，创建或更新失败时退回完整文本答复。流式更新失败、限频和最终送达行为仍需以真实平台验收为准。

### 新建与切换会话

- **发送 `/new` 或纯文字“新建会话”**：开启新会话并清空当前上下文。存在旧会话时，后台总结旧会话并更新配置目录旁的用户记忆，同时为新会话做预连接。总结不会阻塞新会话，也不会把总结内容发回飞书。
- **发送 `/sessions` 或纯文字“切换会话”**：按需发送一张会话卡片，列出本次桥接进程内、当前绑定用户和当前工作区的会话。卡片支持翻页、查看记录和继续指定会话。
- 活跃任务运行期间，切换会话会被拒绝并提示稍后重试，避免静默打断任务。
- 桥接重启后会话卡片列表清空。旧卡片不会改接其他会话，需重新发送 `/sessions` 或 `/new`。
- 在飞书可切换菜单选择“新建会话”或“切换会话”，与手动发送 `/new`、`/sessions` 等效。只有去掉首尾空白后整条文字完全等于菜单名或斜杠命令时才触发，普通句子不会误触。

### 入站附件

可以单独发送图片或普通文件，也可以在一条消息中携带说明和附件。图文消息每条最多接收 5 个附件，附件保存到 `<workspace>/lark_file/msg-<随机>/<原文件名>`，每次下载使用独立随机目录。

- 飞书资源下载当前不使用 Range，单文件必须小于 `100,000,000` 字节。
- 文件名、断流、目录异常或磁盘写入失败时，本次消息安全失败并清理临时产物。
- 只有附件、没有文字时，桥接回复“已收到文件”并保留附件引用。带文字的附件进入当前任务。
- 原有 `<workspace>/inbox/` 内容保持原位，不迁移、不复制、不覆盖、不删除。新下载只写入 `lark_file`。
- `lark_file` 仅接收入站附件，不是默认交付目录。Copilot 可按任务需要在工作区或本机其他位置读写文件。

### 回传本机文件

用户在已绑定私聊中可直接说“把报告.xlsx 和图表.png 发给我”，也可以让 Copilot 主动回传本轮产物。`send_file_to_chat` 使用当前有效轮次授权，同一轮可以回传多个用户选定文件，收件人固定为当前私聊。

规则：

- 路径可以是相对工作区根目录的完整路径，也可以是本机绝对路径。只写文件名时模型应先确认目标。
- 文件必须是 Copilot 当前用户可读的普通文件，实际发送时还必须非空且不超过 `30,000,000` 字节。
- 目录、特殊文件、不可读文件、空文件、超过上限的文件和发送期间发生变化的文件会被拒绝。
- 实际发送受飞书当前上传能力、资源类型和配额限制。
- `/send` 不再是桥接文件命令，也不会由桥接直接回传文件。请用自然语言说明目标文件；模型是否调用 `send_file_to_chat` 仍取决于当前任务和有效轮次授权。
- 文件回传授权只对当前绑定会话和当前有效轮次开放。其他用户、其他聊天、过期卡片和后台总结不能借用该授权。

### 用户记忆与用量

- **记忆**：桥接从配置目录旁加载当前用户最新成功版本的记忆，最多保留 50 条，分为偏好、身份和习惯。身份类内容只来自用户主动说明的稳定角色、背景或身份，不能从飞书账号、平台资料或模型推断补充实际个人资料。记忆不保存应用凭据、令牌、口令、验证码、证件号、银行卡号、联系方式或其他秘密。空输出、格式错误、超时或写入失败不会覆盖上一成功版本。
- **用量**：当前用户消息触发的 Copilot 调用如果有 SDK 可靠用量，最终回复末尾会自动追加一次 `本消息花费 <数值> credit`。无可靠数据、数据不完整、其他用户调用和 `/new` 后台总结不显示或不计入该尾注。模型不得自行估算或补写。

## 兼容与升级

- **身份兼容**：`0.1.1` 新装省略 `allowedOpenIds`，由首位有效私聊自动绑定并持久化。旧配置中的单个本人 `allowedOpenIds` 继续沿用。不能把其他应用或其他人的 `open_id` 加入白名单。
- **重新绑定**：自动绑定状态与 `appId` 绑定。更换飞书应用时应使用新的应用配置并重新完成首次私聊绑定。需要清除旧绑定时，经确认后卸载并清理桥接状态，再由本人发送首条有效私聊。
- **配置保留**：重复运行安装器时，已有规范配置默认保留。升级前仍应通过企业备份流程保存需要保留的配置和工作区。
- **附件兼容**：升级后新附件进入 `lark_file/msg-<随机>/`。旧 `inbox` 内容不迁移，已有文件不会被删除或覆盖。
- **菜单升级**：飞书后台改为可切换菜单，菜单名称直接填写“新建会话”和“切换会话”，响应动作选择“发送文字消息”，无需另外填写发送内容。旧的 `application.bot.menu_v6` 推送事件配置不再属于当前流程，故障按 [旧菜单按钮链路诊断](docs/button-diagnosis.md) 排查。
- **卡片订阅升级**：普通对话和菜单发文字只依赖 `im.message.receive_v1`。启用 `/sessions` 卡片按钮操作时，再单独添加并发布 `card.action.trigger`。
- **会话兼容**：会话列表和卡片操作只属于当前桥接进程。重启不恢复旧卡片映射，历史 Copilot 会话缓存不会自动进入列表。
- **预检失败保护**：升级在停止旧服务前检查系统 Copilot CLI、协议和登录；任一检查或安装失败时返回错误，不得停止或破坏当前可用服务和已有配置。
- **PKG 覆盖升级**：`0.1.0` 用户可执行上方一键命令，或直接双击已核对来源和 SHA-256 的 `0.1.2` PKG，并在系统安装器完成后打开 `/Applications/LarkBridge.app` 一次。已有规范配置会自动沿用，不重新询问，并保留工作区、绑定身份、用户数据与 LaunchAgent。全新用户打开应用后按提示初始化。
- **Agent 命令行等价**：已有规范配置的老用户可由本机 Agent 以当前普通用户运行 `/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh --upgrade`。这一步替代打开应用一次，二者择一即可。如果应用目录仍是 `0.1.0`，运行旧脚本只会重复旧版，不能代替安装 `0.1.2` PKG。
- **禁止升级清理**：升级不得执行卸载、`reset` 或 `--purge`，不得删除规范配置、工作区、用户记忆、状态或日志，不得绕过 Gatekeeper 或企业设备策略。
- **升级验证**：完成打开应用或执行 Agent 命令行等价步骤后，读取应用版本并运行状态脚本。只汇报脱敏状态，不读取或展示 `config.json`：

```bash
plutil -extract CFBundleShortVersionString raw -o - /Applications/LarkBridge.app/Contents/Info.plist
/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/status-mac.sh
```

- **离线升级**：离线 ZIP 的覆盖安装、数据保留、校验和失败回退方式以 [离线安装与分发](docs/offline-install.md) 及实际打包交付为准。

## 状态、卸载与排障

在源码仓库或解包后的 `LarkBridge/` 目录查看状态：

```bash
./scripts/status-mac.sh
```

状态命令输出一行 JSON，并返回以下退出码：

| 退出码 | 状态 | 含义 |
| --- | --- | --- |
| `0` | `healthy` | 安装、配置、单实例、前提和运行状态正常 |
| `2` | `degraded` | 已安装但至少一项检查未通过 |
| `3` | `not_installed` | 尚未安装 |
| `1` | 错误 | 参数、平台、Node 或执行环境错误 |

`./scripts/install-mac.sh --status` 与状态脚本等价。状态脚本不接受额外参数。

默认卸载会停止并移除 LaunchAgent 与安装副本，保留 `config.json`、`state`、`runtime`、日志和用户工作区：

```bash
./scripts/uninstall-mac.sh
```

`--purge` 会额外删除 `config.json`、`state`、`runtime` 和 `~/Library/Logs/LarkBridgeMac`，应用数据目录为空时一并移除：

```bash
./scripts/uninstall-mac.sh --purge
```

默认卸载和 `--purge` 都不会删除 `<workspace>` 内的用户文件，也不修改源仓库、全局 npm 或其他 LaunchAgent。当前 `--purge` 的删除清单不包含 `config.json` 同目录的 `memory*.md`，需要清理用户记忆时应先确认归属并单独处理。

兼容调用也可使用：

```bash
./scripts/install-mac.sh --status
./scripts/install-mac.sh --uninstall
./scripts/install-mac.sh --uninstall --purge
```

排障时优先运行状态命令，再查看 `~/Library/Logs/LarkBridgeMac/stdout.log` 和 `stderr.log` 中的固定事件名与脱敏原因码。不要输出完整配置、消息正文、附件名、完整 `open_id`、Copilot 凭据或原始响应体。

## 安全与数据外发

- 飞书侧会接收消息、事件、会话卡片、用量尾注和用户请求回传的文件。
- Copilot 会把完成任务所需的提示、工作区内容、附件引用和上下文发送到 GitHub Copilot 或其配置的模型服务，还可能访问联网工具、MCP、shell 和其他本机文件。
- 桥接自身不建设云端中转服务，也不会为下载附件访问消息中的任意 URL。Copilot Agent 拥有联网和工具权限，组织需另行评估网络出口和数据外发策略。
- 本机完整 Agent 模式不提供工作区沙箱。`workspace`、`lark_file` 和回传路径只描述默认位置或传输规则，不能限制完整 shell 按当前 macOS 用户权限访问文件。
- 附件、网页、仓库文件和模型上下文可能包含提示注入内容。只在受信任的专用 Mac、受限账户和获批数据范围内使用，保护飞书账号、应用凭据和本人私聊入口。
- 任何真实“支持”或“验收通过”结论都应以自动化测试和另行执行的 `0.1.2` 集成验收脱敏记录为准。

## 文档

- [离线安装与分发](docs/offline-install.md)
- [飞书企业自建应用配置与灰度排障](docs/FEISHU.md)
- [员工智能体安装与升级指引](docs/INSTALL_AGENT.md)
- [飞书 Bridge 速查](docs/Bridge速查.md)
- [旧菜单按钮链路诊断](docs/button-diagnosis.md)
- [真机试点与验收方案（历史基线）](docs/PILOT.md)
- [新版产品需求基线](docs/bridge-prd.md)
- [Copilot CLI / SDK 会话能力核对](docs/copilot-sessions.md)
- [长期路线图](docs/ROADMAP.md)
- [产品需求文档（历史基线）](docs/PRD.md)
