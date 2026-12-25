# LarkBridge for Mac 0.1.3（本地 Agent 定制版）

LarkBridge for Mac 是一个 macOS 用户级桥接程序。它通过飞书企业自建应用的长连接接收本人指令，把消息交给当前 Mac 上已安装并登录的 GitHub Copilot CLI，再将结果返回飞书。`0.1.3` 包含受限群聊协作与机器人身份只读云文档工具；当前实现与真实环境验收状态见下文及 [产品需求基线](docs/bridge-prd.md)。

## 当前交付状态

- 当前版本为 `0.1.3`（代码基线 `51d75d7` 已推送）。`0.1.3` 目前只有 Mac 本地服务健康结果，**尚未创建 `v0.1.3` tag/Release，也没有可下载资产**；不要引导或使用未发布的下载地址。
- 长期只交付 Apple Silicon M 系列原生 `arm64` 的 `LarkBridge-0.1.3-macos-arm64.pkg` 与同名 `.pkg.sha256`。不再构建、测试或发布 Intel `x64` 包。
- Git 只用于代码同步。构建默认不发布、不安装、不影响现有服务；只有用户明确要求并完成备份时才执行安装或升级。
- 本机目标为 `Mac.51vr.local` 的 `/Users/disdrug/code/lark/lark_bridge`，已实测 Node 26 和原生 macOS。旧 GitHub Actions workflow 已移除，不使用托管 runner。

## 核心边界

- **一人一应用一 Mac 一实例**：每位员工使用独立的企业自建应用。不要共享 `appId`、`appSecret`，也不要在多台 Mac 上同时运行同一个应用。
- **新装自动绑定本人**：首次绑定前，应用可用范围应仅包含本人，并由本人发送第一条有效私聊消息。桥接把该发送者的 `open_id` 写回规范 `config.json` 的单值 `allowedOpenIds`。群聊、机器人消息、无效消息和旧菜单事件不能触发绑定。
- **配置优先和旧绑定迁移**：配置中已有单值 `allowedOpenIds` 时沿用该身份；配置未绑定时，符合条件的旧绑定会迁移到配置，再由配置作为授权依据。更改绑定后重启 Bridge。新装没有旧绑定且配置省略 `allowedOpenIds` 或为空数组时，才由首个有效私聊绑定。
- **私聊与群聊**：本人私聊按现有路径处理。群聊使用独立的受限会话和当前消息授权，真实飞书与 Mac 行为仍须验收；规则和风险见下方“群聊与协作机器人”。
- **可切换菜单**：在飞书“机器人自定义菜单”中选择**可切换菜单**，菜单名称直接填写“新建会话”和“切换会话”，响应动作选择**发送文字消息**，无需另外填写发送内容。Bridge 会把这两个纯文字菜单名分别按 `/new` 和 `/sessions` 处理。该模式不占用输入框上方空间，不需要旧菜单事件 `application.bot.menu_v6`。
- **会话按需查看**：`/sessions` 只在请求时发送单张卡片，可翻页、查看会话记录并继续指定会话。列表仅包含本次桥接进程内、当前绑定用户和当前工作区的会话，不会扫描本机其他 Copilot 历史。进程重启后列表清空，旧卡片不能静默恢复其他会话。
- **无入站端口**：飞书消息和卡片回传交互均通过出站长连接接收，Mac 不开放公网或局域网监听端口。普通菜单发文字只需 `im.message.receive_v1`；点击会话卡片按钮还需另行订阅“卡片回传交互 `card.action.trigger`”。
- **本人私聊的本机 Agent 权限**：私聊开启 `enableConfigDiscovery`，不设置本机工具白名单。Copilot 可使用本机 CLI 提供的工具与配置，读取和处理当前用户有权访问的本机文件；文件回传另受当前轮次授权约束。工作区只是默认启动目录，不能限制 Copilot 访问工作区外文件。群聊使用下文所述的受限工具策略。
- **私聊文件传输边界**：`lark_file` 只接收飞书入站附件，新附件保存在 `<workspace>/lark_file/msg-<随机>/<原文件名>`。原有 `inbox` 和其他文件不迁移、不覆盖、不删除。入站下载当前不使用 Range，单文件必须小于 `100,000,000` 字节。出站可在同一轮回传多个用户选定且 Copilot 可读的普通文件，单文件必须非空且不超过 `30,000,000` 字节。群附件按下文的最终安全要求处理。
- **私聊命令**：`/new` 和 `/sessions` 由桥接直接处理；整条纯文字为“新建会话”或“切换会话”时也分别复用同一处理，包含这些词的自然语言句子仍交给模型。`/send` 用户命令已取消，不再由桥接直接解析并发送文件。需要回传时，直接使用自然语言说明目标文件，例如“把刚才生成的两个 PDF 发给我”。
- **提示词与用量**：`prompt.md` 是随安装副本分发的 UTF-8 运行时资源，沿用简洁、直接的本地 Agent 协作风格。每轮仅当 SDK 提供可靠且可归因的用量时，最终回复末尾自动显示一次 `本消息花费 <数值> credit`。缺少可靠数据时不显示估算数字。
- **私聊会话记忆**：存在旧会话时，`/new` 会在后台请求 Copilot 总结旧会话并更新配置目录旁的用户记忆，最多保留 50 条，分为偏好、身份和习惯。身份指用户主动说明的稳定角色、背景、身份，不由桥接从平台资料或模型推断补充。新会话建立和预连接不等待总结完成，总结失败保留上一成功版本，总结内容不回传飞书；群会话不得注入私聊记忆。
- **凭证边界**：`appSecret` 不写入命令行参数、plist、日志或提示词。Copilot 进程以当前 macOS 用户身份运行；本人私聊开放完整本机工具，群会话使用受限工具策略，均不能当作操作系统级秘密隔离沙箱。请保护 `config.json` 权限，不要把秘密放入对话或附件。

## 运行前提

1. 当前登录用户的 macOS 桌面会话可用，Mac 能访问飞书、GitHub Copilot 和模型服务所需网络端点。
2. 从源码安装时，Node.js 必须为 `22.12.0` 或更高版本。离线 ZIP 随包携带运行时，目标 Mac 不需要预装 Node。
3. 优先复用本机已安装并持久登录的正式 GitHub Copilot CLI，运行时支持协议 4。ZIP 与 PKG 不携带 Copilot CLI。Bridge 默认使用 `claude-sonnet-5.5`；可在 Bridge 的 `config.json` 中显式设置 `model`，新建和恢复会话均传入所选模型，并通过 `getCurrent` 核对实际选择。可比较的模型明确不匹配时会报错；实际可用性仍须在目标环境验证。
4. 已准备独立的企业自建应用机器人、应用权限、长连接事件和可用范围。
5. 新装未绑定 `open_id` 时，飞书应用可用范围先只保留本人，避免首位有效私聊被其他人占用。使用云文档或群聊前，按 [飞书侧配置](docs/FEISHU.md) 完成相应应用权限、资源授权和发布。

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

安装后单独运行 `copilot --version` 复核版本；尚未登录时再运行 `copilot login`。完成后重新打开 `/Applications/LarkBridge.app`，源码仓库或解包目录重新运行 `./scripts/install-mac.sh`。不要使用 `sudo`。当前只以 Apple Silicon 原生 `arm64` 为目标，不再构建、测试或发布 Intel 包；`0.1.3` 的 PKG 安装升级仍需在用户明确授权后另行验收，历史结果不能替代该验收。

### 飞书云文档与 CLI

`./scripts/install-mac.sh` 的普通安装、`--config` 安装和 `--upgrade` 会在 Bridge 基础安装完成后检查飞书 CLI，并仅在安装或升级流程中自动检测、尝试更新官方 `@larksuite/cli` 到最新稳定版。离线 ZIP 的安装入口和打开 PKG 安装后的应用也会进入安装流程；`--status`、卸载、帮助、日常启动、`--lark-doc` 和文档读取都不会查询新版或安装 CLI。飞书 CLI 不替代 GitHub Copilot CLI，也不要求登录个人飞书 CLI。

安装器检查 Bridge 私有目录、`PATH`、`~/.local/bin` 和常见系统目录中的 `lark-cli` 候选，以可解析的版本输出和 `docs +fetch --help` 能力检查筛选可用项，并在多个候选中优先较新版本。已有可用版本等于或高于最新稳定版时直接复用，不降级；需要更新时通过本机 npm 和网络将官方最新稳定 `@larksuite/cli` 安装到 `~/Library/Application Support/LarkBridgeMac/lark-cli`，不会全局安装、覆盖或删除旧全局 CLI。安装或更新只变更 Bridge 管理的程序文件，保留用户现有 CLI 登录和配置；该检查不验证既有 CLI 来源，请确保其来自可信渠道。

安装结果 JSON 的 `larkCli.status` 为 `available`、`installed` 或 `unavailable`，不可用时另有原因。npm 缺失、离线、最新稳定版查询失败或 CLI 安装、切换失败不会撤销已完成的 Bridge 基础安装；已有可用旧版会保留并继续可用，也不会阻断 SDK 读取；SDK 访问云文档仍需网络。联网后可重新运行安装或升级入口重新检测。离线包不内置飞书 CLI，本机缺失时安装器仍可能尝试联网。

**Copilot 读取路径**：正常启动时 Bridge 通过飞书 SDK 使用应用身份读取 `docx` 的 `raw_content` 纯文本；`wiki` 先调用 `get_node`，仅支持解析后指向 `docx` 的节点。此路径不依赖飞书 CLI 是否安装。安装结果中 `documentRead.status = available`、`backend = feishu_api` 只表示已配置该后端，不代表网络、应用权限或目标资源授权已经验证。

`read_lark_document` 根据本机配置的 `appId` 和 `appSecret`，以应用机器人身份只读取已授权的飞书文档；`docx` 需要 `docx:document:readonly`，`wiki` 还需 `wiki:node:read`，并须授予目标文档或知识库的资源阅读权限。配置见 [飞书侧配置](docs/FEISHU.md)。未授权、认证失败或网络故障时应提示原因，不回退为用户身份，也不授予写入权限。群聊还须遵守下文的本条消息授权规则；真实环境仍待验收。

**显式 CLI 只读入口**：完成 Bridge 安装并配置应用后，PKG 安装用户可在 Mac 终端运行以下命令，将示例链接替换为已授权给该应用的文档：

```bash
/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh --lark-doc 'https://tenant.feishu.cn/wiki/WikiToken'
```

从源码仓库或解包后的 `LarkBridge` 目录运行时使用：

```bash
./scripts/install-mac.sh --lark-doc 'https://tenant.feishu.cn/wiki/WikiToken'
```

该入口读取一篇文档，直接使用规范 `~/Library/Application Support/LarkBridgeMac/config.json` 中的应用配置，并调用经本地版本与能力检查的官方 CLI `docs +fetch --as bot`；不接受与 `--config` 等其他选项组合，不查询最新版，也不安装或升级 CLI。它与 Copilot 的 SDK 读取是独立路径：CLI 的输出格式遵循官方行为，成功结果以 JSON 输出到终端，可能包含文档内容，应妥善保护。不要在命令行传入或分享 `appSecret`。

CLI 调用会在 `state/lark-cli-tmp` 下建立私有临时目录，将应用密钥写入仅当前用户可读的临时文件，并在临时配置中以文件引用传递；结束时尽力删除临时目录。它保留当前用户的 HOME，未覆盖官方 DPoP 默认策略；官方 CLI 仍可能读取或更新当前用户**同一应用**的钥匙串条目及令牌缓存，临时配置不等于对这些状态完全隔离。发生异常退出时，残留临时目录会在后续调用时按清理规则处理。具体权限、排障和验收见 [飞书侧配置](docs/FEISHU.md)。

## 本机构建、校验与交付

构建只在 `Mac.51vr.local` 的 `/Users/disdrug/code/lark/lark_bridge` 本机、Apple Silicon 原生 arm64 Terminal 执行。Git 只同步代码，不使用 GitHub Actions 或托管 runner，也不再构建、测试或发布 Intel 包。用户已在本机时直接运行，无需再询问或转交其他会话：

```bash
npm run build:mac-local
# 等价入口
bash scripts/build-mac-local.sh
```

脚本不接受构建参数，仅支持 `--help`；内部依次调用 `node scripts/build-offline.js --arch arm64` 和 `bash scripts/build-pkg.sh arm64`。它准备固定 Node `26.15.1` 与锁定依赖，并在临时目录完成 PKG 构建、sidecar、单应用载荷、必需文件、版本、`arm64` 架构和隔离入口导入校验；不会发布、打开或安装 PKG，也不会修改或重启现有服务。

首次交付目录为 `artifacts/macos-arm64/0.1.3/`，重复构建依次使用 `0.1.3-2/`、`0.1.3-3/`，不覆盖旧目录。每个目录只含：

```text
artifacts/macos-arm64/0.1.3/LarkBridge-0.1.3-macos-arm64.pkg
artifacts/macos-arm64/0.1.3/LarkBridge-0.1.3-macos-arm64.pkg.sha256
```

在入口打印的本次输出目录执行本地复核：

```bash
cd artifacts/macos-arm64/0.1.3
shasum -a 256 -c LarkBridge-0.1.3-macos-arm64.pkg.sha256
```

`.pkg.sha256` 只有一行，格式为 `<64 位小写 SHA-256><两个空格><PKG 文件名>`。当前内部包未签名、未公证，`pkgutil --check-signature` 应显示 `Status: no signature`；只交付本次目录中的 PKG 与 sidecar。详见 [仓库执行与交付约定](AGENTS.md) 与 [PKG 构建与验收](docs/pkg.md)。

`scripts/download-pkg.sh` 仅保留为历史或未来真实发布时的可选下载通道，沿用原版本约定并拒绝 Intel；当前没有真实 Release，本文不提供未发布包的下载命令、脚本摘要或 URL。只有用户明确要求安装或升级时，才先做仓库外私有备份再操作；升级不得使用 `--purge` 或删除用户数据。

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
5. 准备自包含安装副本、启动用户级 LaunchAgent 并检查单实例状态；随后在安装或升级流程中检测并尝试更新飞书 CLI，较新可用版本复用不降级，旧全局 CLI 保留，更新失败不撤销基础安装且保留可用旧版，也不单独阻断 macOS 的 SDK 文档读取。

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
  "copilotPath": "/Users/<user>/.local/bin/copilot",
  "model": "claude-sonnet-5.5"
}
```

约束如下：

- `appId`、`appSecret` 必填，不接受未知字段或占位值。
- `allowedOpenIds` 可省略或为空数组。没有可迁移旧绑定时，第一位有效私聊发送者自动绑定，结果写入 `config.json` 的单值数组。旧绑定迁移和显式配置优先级见“兼容与升级”。
- `model` 可省略，默认 `claude-sonnet-5.5`；也可显式填写账号可用的其他模型标识。Bridge 创建或恢复会话均传入该值，不改变本机 Copilot CLI 的全局配置；`getCurrent` 返回可比较的模型且明确不匹配时会报错。返回内容没有可比较的模型标识时不能据此认定模型已生效，仍须在目标环境检查。
- `workspaceEnabled` 可省略，旧配置默认按 `true` 处理。
- 开启工作区时 `workspace` 必填，是 Copilot 默认工作目录，也是 `<workspace>/lark_file/` 父目录。它不再强制承载输出产物。
- `workspaceEnabled: false` 时不得填写 `workspace`，运行时改用 `~/Library/Application Support/LarkBridgeMac/workspace`。
- `workspace` 必须是绝对路径，不能是文件系统根目录 `/`。安装器会创建缺失目录，已有目录必须真实可写。
- `copilotPath` 是可选的 Copilot CLI 绝对路径。显式配置后严格生效，失效时须修正或清除；清除后才会重新自动探测本机系统 `copilot`。
- 配置目录权限应为 `0700`，`config.json` 权限应为 `0600`，配置文件不得是符号链接或硬链接。
- 本地配置、密钥、证书、状态、日志、依赖目录和运行数据不得提交到 Git。

编辑规范配置后，在当前任务结束后重启用户级 Bridge，使配置重新加载：

```bash
launchctl kickstart -k "gui/$(id -u)/com.larkbridge.mac"
```

## 飞书侧准备

完整步骤、官方链接、权限 JSON、长连接顺序、发布审核和排障见 [飞书企业自建应用配置与灰度排障](docs/FEISHU.md)。群聊和云文档应按该文档的 `0.1.3` 口径配置；若文件仍为旧版，需等待权限说明同步，不应套用旧版“仅私聊”权限清单。

要点如下：

- 使用“企业自建应用 + 机器人能力 + 应用机器人”，不要使用群内 Webhook 自定义机器人。
- 私聊、群聊和云文档各自需要的应用权限、资源授权与可见范围以 [飞书侧配置](docs/FEISHU.md) 为准；仅配置 `appId` 和 `appSecret` 并不会自动授予文档访问权。
- 长连接至少订阅 `im.message.receive_v1`。要点击 `/sessions` 卡片中的翻页、查看记录和继续按钮，必须独立订阅“卡片回传交互 `card.action.trigger`”。
- 在机器人自定义菜单中选择**可切换菜单**，菜单名称直接填写“新建会话”和“切换会话”，响应动作选择**发送文字消息**，无需另外填写发送内容。该模式不占输入框上方空间，也不依赖 `application.bot.menu_v6`。
- 权限、事件、菜单或可用范围发生变化后，需要创建应用版本、发布并经企业管理员审核。发布后以目标客户端实际生效状态为准。
- 旧推送事件悬浮菜单的故障排查与历史证据见 [旧菜单按钮链路诊断](docs/button-diagnosis.md)。新装不应再按旧事件键配置菜单。

## 用户级安装位置

| 用途 | 路径 |
| --- | --- |
| 规范配置 | `~/Library/Application Support/LarkBridgeMac/config.json` |
| 用户记忆 | 与 `config.json` 同目录，最多 50 条 |
| 事件去重和旧绑定迁移状态 | `~/Library/Application Support/LarkBridgeMac/state` |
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

### 群聊与协作机器人（0.1.3，待真实环境验收）

以下规则已在源码中接线，真实 Mac、飞书租户及第三方机器人行为仍须验收。先通过本人有效私聊完成绑定，群消息不能首次绑定。每条群任务使用独立临时会话，与私聊及其他群任务隔离，不注入私聊记忆或无关群聊历史。

| 群内事件 | 目标行为 |
| --- | --- |
| 已绑定本人明确真实 @ 本机机器人 | 即使群内有多名真人、机器人为 3 个及以上或群人数暂时未知，也按普通群任务处理；如果只 @ 其他人、其他机器人或全体，没有明确 @ 本机，则静默。前提是事件已投递、本人身份和本机机器人的 @ 可以识别。 |
| 已绑定本人不带任何 @ | 仅当 `user_count = 1` 且 `bot_count` 为 `1` 或 `2` 时响应；机器人为 `3` 个及以上、计数未知或不满足条件时静默。两台机器都符合条件时可能双回。 |
| 其他机器人真实 @ 本机机器人 | 仅当群内唯一真人经身份核实就是本机已绑定本人时，才可发起纯文本推理任务；计数或成员身份无法确认时静默。此入口不依赖协作名单。 |
| 其他用户、群聊首绑、@ 他人或全体但未 @ 本机 | 静默，不执行本地任务。 |

所有群会话均不得调用 shell、MCP、本机文件读写或其他本地操作，不注入私聊记忆，不回传本机文件。本人群任务只可在**本条消息明确给出** `docx` 或 `wiki` 完整 HTTPS 链接时，请求读取已授权给 Bridge 机器人身份的对应文档；还可按下文的双 @ 规则派工。不能用裸 token、转发上下文、历史消息、其他机器人回复或模型猜测补出链接；请求须匹配本条消息中的链接，包括查询参数和锚点。群权限边界须按 [产品需求基线](docs/bridge-prd.md) 验收。其他机器人直接 @ 发起的任务只做文本推理，不调用云文档、派工或其他工具。

群聊不提供本地文件或附件处理；需要处理附件、操作本机文件、执行命令或回传文件时，请使用本人私聊。群任务不支持 `/new`、`/sessions` 等会话或本地管理命令。这些限制是工具和权限策略，不能自行当作操作系统级沙箱保证。

本人要委派任务时，**仅限群内唯一真人经身份核实就是本机已绑定本人**，且本人必须在**同一条消息**同时真实 @ 本机机器人和目标机器人，例如“@A 请让 @B 核实数据后由你汇总”。群内有多名真人，或人数、成员身份无法确认时，不向其他机器人派工；本人明确 @ 本机发起普通群任务仍按上表处理。Bridge 在发送每项派工前再次核实当前绑定人与群成员，检查失败或无法确认时不发送。Bridge 不配置协作机器人名单，目标来自该消息里的 @。

A 可在同群向受邀 B 派工并等待结果；只有 B 在同群**引用 A 发出的原派工消息**作出的回复，才作为本次协作结果。仅 @A 而未引用派工消息不算交付；其他机器人消息不作为本次结果，不读取无关历史。若 B 也是 Bridge，收到机器人派工后只能基于文本推理，不能代读文档或执行本机操作；其他第三方机器人的能力须另行确认。Bridge 收到符合引用关系的回复时不额外要求 @A，但采用仅接收 @ 的飞书权限时，只引用而不 @ 的回复是否能被平台投递须另行验收；让 B 同时引用并 @A 可适配该权限模式。超时会提醒本人，第三方机器人不一定能回复或按约定引用。

**双 @ 会让 A、B 都可能直接响应本人的原消息**，不能保证只有 A 发言或只产生一条答复。其他机器人符合身份条件且真实 @ 本机的新消息可排队；无关联的引用消息不作为新任务。群内任务、派工、回复和发回的结果对群内可见，可能包含本条消息、获授权云文档或协作机器人返回的数据。仅在信任群成员、第三方机器人及其运营方时使用，并控制应用可用范围、群消息权限和数据范围；具体飞书权限与配置见 [飞书侧配置](docs/FEISHU.md)。

### 新建与切换会话

- **发送 `/new` 或纯文字“新建会话”**：开启新会话并清空当前上下文。存在旧会话时，后台总结旧会话并更新配置目录旁的用户记忆，同时为新会话做预连接。总结不会阻塞新会话，也不会把总结内容发回飞书。
- **发送 `/sessions` 或纯文字“切换会话”**：按需发送一张会话卡片，列出本次桥接进程内、当前绑定用户和当前工作区的会话。卡片支持翻页、查看记录和继续指定会话。
- 活跃任务运行期间，切换会话会被拒绝并提示稍后重试，避免静默打断任务。
- 桥接重启后会话卡片列表清空。旧卡片不会改接其他会话，需重新发送 `/sessions` 或 `/new`。
- 在飞书可切换菜单选择“新建会话”或“切换会话”，与手动发送 `/new`、`/sessions` 等效。只有去掉首尾空白后整条文字完全等于菜单名或斜杠命令时才触发，普通句子不会误触。

### 私聊入站附件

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

- **私聊记忆**：桥接从配置目录旁加载当前用户最新成功版本的记忆，最多保留 50 条，分为偏好、身份和习惯。身份类内容只来自用户主动说明的稳定角色、背景或身份，不能从飞书账号、平台资料或模型推断补充实际个人资料。记忆不保存应用凭据、令牌、口令、验证码、证件号、银行卡号、联系方式或其他秘密。空输出、格式错误、超时或写入失败不会覆盖上一成功版本。
- **用量**：当前用户消息触发的 Copilot 调用如果有 SDK 可靠用量，最终回复末尾会自动追加一次 `本消息花费 <数值> credit`。无可靠数据、数据不完整、其他用户调用和 `/new` 后台总结不显示或不计入该尾注。模型不得自行估算或补写。

## 兼容与升级

- **身份兼容**：`0.1.3` 以规范 `config.json` 的单值 `allowedOpenIds` 为授权依据。配置已有值时优先使用它；无值且存在同应用有效旧绑定时，将旧值迁移并写回配置。无可迁移绑定时才由首个有效本人私聊写回绑定。
- **修改绑定**：确认 `open_id` 属于当前应用下的本人，在规范 `config.json` 中修改单值 `allowedOpenIds` 并重启 Bridge。更换应用时须使用新应用对应的本人身份；不要混用其他应用或其他人的 `open_id`。无需通过卸载或清理全部状态来修改单值绑定。
- **配置保留**：重复运行安装器时，已有规范配置默认保留。升级前仍应通过企业备份流程保存需要保留的配置和工作区。
- **附件兼容**：升级后新附件进入 `lark_file/msg-<随机>/`。旧 `inbox` 内容不迁移，已有文件不会被删除或覆盖。
- **菜单升级**：飞书后台改为可切换菜单，菜单名称直接填写“新建会话”和“切换会话”，响应动作选择“发送文字消息”，无需另外填写发送内容。旧的 `application.bot.menu_v6` 推送事件配置不再属于当前流程，故障按 [旧菜单按钮链路诊断](docs/button-diagnosis.md) 排查。
- **卡片订阅升级**：普通对话和菜单发文字只依赖 `im.message.receive_v1`。启用 `/sessions` 卡片按钮操作时，再单独添加并发布 `card.action.trigger`。
- **会话兼容**：会话列表和卡片操作只属于当前桥接进程。重启不恢复旧卡片映射，历史 Copilot 会话缓存不会自动进入列表。
- **预检失败保护**：升级在停止旧服务前检查系统 Copilot CLI、协议和登录；任一检查或安装失败时返回错误，不得停止或破坏当前可用服务和已有配置。
- **PKG 本机安装**：`0.1.3` 尚无 Release 或下载资产。只有用户明确授权，且已在本机生成并校验 `LarkBridge-0.1.3-macos-arm64.pkg` 后才进入安装流程；先按仓库约定备份，再打开系统安装器完成安装并打开 `/Applications/LarkBridge.app` 一次。已有规范配置会沿用，升级流程仍需按实际目标机验收。
- **Agent 命令行等价**：已有规范配置的老用户可由本机 Agent 以当前普通用户运行 `/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh --upgrade`。这一步替代打开应用一次，二者择一即可。须先确认应用内载荷为 `0.1.3`；运行旧版脚本不会安装新版。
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
- Copilot 会把完成任务所需的提示和上下文发送到 GitHub Copilot 或其配置的模型服务。私聊任务还可能发送工作区内容和附件引用，或访问联网工具、MCP、shell 和其他本机文件；群任务应遵守上文的受限策略。
- 桥接自身不建设云端中转服务，也不会为下载附件访问消息中的任意 URL。私聊 Copilot Agent 拥有联网和工具权限，组织需另行评估网络出口和数据外发策略。
- 本人私聊的完整 Agent 模式不提供工作区沙箱。`workspace`、`lark_file` 和回传路径只描述默认位置或传输规则，不能限制私聊 shell 按当前 macOS 用户权限访问文件；群会话不开放 shell。
- 附件、网页、仓库文件和模型上下文可能包含提示注入内容。只在受信任的专用 Mac、受限账户和获批数据范围内使用，保护飞书账号、应用凭据和本人私聊入口。
- 任何真实“支持”或“验收通过”结论都应以自动化测试和另行执行的 `0.1.3` 集成验收脱敏记录为准。

## 文档

- [仓库执行与交付约定](AGENTS.md)
- [PKG 本机构建与验收](docs/pkg.md)
- [当前交接说明](docs/HANDOFF.md)
- [离线安装与分发](docs/offline-install.md)（组件与历史背景；现行交付以本文件和 `AGENTS.md` 为准）
- [飞书企业自建应用配置与灰度排障](docs/FEISHU.md)
- [员工智能体安装与升级指引](docs/INSTALL_AGENT.md)（历史参考）
- [飞书 Bridge 速查](docs/Bridge速查.md)（历史参考）
- [旧菜单按钮链路诊断](docs/button-diagnosis.md)
- [真机试点与验收方案（历史基线）](docs/PILOT.md)
- [新版产品需求基线](docs/bridge-prd.md)
- [Copilot CLI / SDK 会话能力核对](docs/copilot-sessions.md)
- [长期路线图](docs/ROADMAP.md)
- [产品需求文档（历史基线）](docs/PRD.md)
