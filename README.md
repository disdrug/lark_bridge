# LarkBridge for Mac

LarkBridge for Mac 是一个 macOS 用户级桥接程序。它通过飞书企业自建应用的长连接接收本人私聊，把文本任务交给当前 Mac 上已经安装并登录的 GitHub Copilot CLI，并将结果通过飞书返回。

> 当前仓库为 v0.1 实施基线。安装脚本、运行程序和验收结果以仓库实际交付为准；Mac 登录生命周期与真实飞书联调仍待测试，完成前不应把本文目标描述为已经验证的产品能力。

## 核心边界

- **一人一应用一 Mac 一实例**：每位员工使用独立的企业自建应用，只绑定本人唯一 `open_id`。不要向他人共享 `appId` 或 `appSecret`，也不要在多台 Mac 上同时运行同一个应用。
- **仅本人私聊**：打开与机器人的私聊后直接发送文字即可转给 Copilot，正常对话不需要命令，也不需要 `@` 机器人。群聊、机器人消息、未知发送者和未授权会话不进入任务队列，不下载资源，也不调用 Copilot。
- **悬浮菜单**：单聊可通过推送事件 `application.bot.menu_v6` 配置“新建会话”和“帮助”，对应 `event_key` 为 `new_session` 与 `help`。前者执行与 `/new` 相同的逻辑，后者返回发送消息、附件和自然语言回传文件的说明；需在飞书后台配置并发布对应菜单键。
- **无入站端口**：飞书事件通过出站长连接接收，Mac 不开放公网或局域网监听端口。
- **无无人值守 shell**：桥接程序不提供自动命令执行入口，不自动批准 Copilot 的 shell、命令、工作区外路径或整机权限请求。遇到权限请求时应阻塞或安全失败，由本人回到 Mac 处理。
- **文件回传到本人私聊**：可以直接说“把刚才那个 PPT 发给我”，也可以用 `/send <相对路径>`。两种方式共用文件检查，不能指定其他收件人。
- **不解析 Office/图片**：收到的图片、`xlsx`、`pptx` 等只是附件。桥接只提供 `lark_file` 文件根内的目录列表和文本读写能力，不承诺解析、生成或编辑二进制 Office/图片文件。
- **凭证隔离**：`appSecret` 只供桥接进程读取，不放入命令行参数、环境变量、plist、日志或 Copilot 提示。桥接不读取、复制或输出 Copilot 的登录凭据。

## 运行前提

1. 当前登录用户的 macOS 桌面会话可用，且 Mac 可访问所需网络端点。
2. Node.js `>=22.12.0`。项目使用 `@microsoft/copilot-sdk@2.0.16`，运行时通过本地 CLI，不进入旧 SDK 路径。
3. 本机已安装正式 GitHub Copilot CLI，且其版本支持协议 4；项目已核对 `1.0.128` 使用协议 4，但不把该版本表述为所有环境的最低版本。
4. 已通过正式 GitHub Copilot CLI 完成本机持久登录。不要依赖临时 `COPILOT_GITHUB_TOKEN`、`GH_TOKEN` 或 `GITHUB_TOKEN` 环境变量。
5. 已有一个已配置机器人、事件订阅、所需权限和可用范围的飞书企业自建应用，并已安全取得该应用的 `appId` 与 `appSecret`。
6. 已在该应用下取得本人的 `open_id`，且 `allowedOpenIds` 中只填写这一个值。
7. 可准备一个当前用户可读写的绝对工作目录，建议使用 `~/LarkBridgeWorkspace`；也可在首次安装时对“使用指定的 Copilot 工作区？[Y/n]”回答 `n`，或在新配置中写 `workspaceEnabled: false`。

模型基线：桥接在每次新建和恢复 Copilot 会话时显式要求本地 CLI 目录已核准的 `claude-sonnet-5.5`、标准档 200k 输入预算和 `high` 推理强度，不依赖 CLI 全局模型设置。账号无权使用该模型时应明确失败，不能静默换模型；真机验证状态见 [PILOT](docs/PILOT.md)。

### Copilot CLI 官方准备入口

安装或更新：

```bash
npm install -g @github/copilot
```

持久登录：

```bash
copilot login
```

也可以在 `copilot` 交互会话中执行 `/login`。CLI 完成登录后会使用本机安全存储，不需要、也不应把令牌写进 LarkBridge 配置。

官方文档：

- [安装或更新 GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli)
- [认证 GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli)
- [Copilot CLI 命令参考](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)

`copilot update` 是命令行的官方更新入口；交互会话内也可使用 `/update` 或 `/upgrade`。通过 npm 重新执行上面的安装命令同样可更新到最新稳定版。

## 飞书侧准备

IT 或应用所有者需要先完成飞书开放平台配置。完整步骤、官方链接、个人智能体入口区别、同应用 `open_id` 获取方法、长连接与事件先后顺序、发布审核和灰度排障见 [飞书配置与发布](docs/FEISHU.md)。

注意：

- 本方案使用“企业自建应用 + 机器人能力 + 应用机器人”，不是只支持群内单向推送的自定义 Webhook 机器人。
- 官方公开的《应用概述》仅定义“企业自建应用”和“商店应用”。`PersonalAgent` 是仓库实现笔记中出现过的注册参数或智能体应用创建入口，不应宣传为第三种官方应用类型，也不能把不同应用的 `open_id` 混用。
- 事件订阅、权限或可用范围发生变化后，通常需要创建并发布新版本，经企业管理员审核通过才会生效。
- 运行时只申请 5 个应用身份 Scope：`im:message.p2p_msg:readonly`、`im:message:send_as_bot`、`im:message:readonly`、`im:resource`、`cardkit:card:write`。`docs/FEISHU.md` 提供可直接批量导入的 JSON；菜单事件 `application.bot.menu_v6` 不增加权限。
- 员工本人在 API 调试台选中同一个企业自建应用，通过“发送消息”的 `receive_id_type=open_id` 快速复制自己的 `open_id`，不需要额外通讯录权限。只有改用 `batch_get_id` 时才另评 `contact:user.id:readonly`。

## 安装

进入 IT 提供并已完成的 clone 目录，执行单一安装入口：

```bash
./scripts/install-mac.sh
```

首次安装且规范配置不存在时，脚本会先询问 Copilot CLI 路径（位于标准位置时可留空自动探测），并在收集任何飞书配置之前检查本地 Copilot CLI 的协议 4 支持和登录状态；未登录时会明确提示先在终端运行 `copilot login` 并退出，不会先索取应用秘密。检查通过后再交互式询问应用信息，并询问“使用指定的 Copilot 工作区？[Y/n]”：回车或 `Y` 继续询问工作目录；`n` 不追问路径，改用 `~/Library/Application Support/LarkBridgeMac/workspace` 下的默认目录。秘密值应由员工直接在终端中输入，不要粘贴到智能体聊天、工单、群聊或仓库文件。规范配置已经存在时，默认保留，不会重新追问配置。

由智能体代为启动交互式安装时，使用：

```bash
./scripts/install-mac.sh --terminal
```

它会在新的终端窗口中运行安装器：安装成功后自动关闭该窗口，失败时保留窗口显示脱敏错误并等待回车关闭。

如果 IT 已通过安全渠道下发本地配置文件，可使用预配模式：

```bash
./scripts/install-mac.sh --config /secure/local/config.json
```

`--config` 必须使用绝对路径。上述路径只是示例；源配置只由安装器读取并复制到规范位置，不应位于仓库或工作区内，也不应把内容发送给聊天中的智能体。

安装约束：仅支持 macOS、仅允许当前普通用户运行，拒绝 `root`；校验 Node、正式本地 Copilot CLI 的协议 4 支持和持久登录前提；按已提交的锁文件执行 `npm ci --omit=dev --ignore-scripts --no-audit --no-fund`，不编译，不写系统目录。安装器在暂存目录准备完整副本和固定依赖，失败时回滚；成功后写入用户级 LaunchAgent，移除源码 clone 不影响安装副本运行。

### 配置文件格式

规范位置是：

```text
~/Library/Application Support/LarkBridgeMac/config.json
```

内容形状如下，尖括号中的值均为占位符：

```json
{
  "appId": "<app-id>",
  "appSecret": "<app-secret>",
  "allowedOpenIds": ["ou_<same-app-owner-open-id>"],
  "workspaceEnabled": true,
  "workspace": "/Users/<user>/LarkBridgeWorkspace",
  "copilotPath": "/Users/<user>/.local/bin/copilot"
}
```

约束：

- `appId`、`appSecret`、`allowedOpenIds` 必填，不接受未知字段或占位值；
- `workspaceEnabled` 是可选布尔值，旧配置不填时等同 `true`；
- 开启工作区时 `workspace` 必填，表示用户选定的 Copilot 工作目录；附件、回传和受限工具只使用其下的 `lark_file` 子目录；
- `workspaceEnabled: false` 时不得填写 `workspace`，运行时使用 `~/Library/Application Support/LarkBridgeMac/workspace`，实际文件根为该目录下的 `lark_file`；
- `copilotPath` 是可选的非秘密绝对路径，仅在 Copilot CLI 不在自动探测位置时需要；
- `allowedOpenIds` v0.1 只允许一个本人 `open_id`；
- `workspace` 必须是绝对路径且不能是文件系统根目录 `/`；目录不存在时由安装器自动创建，已存在时必须是可写目录；其下的 `lark_file` 不存在时自动创建；
- 配置目录权限应为 `0700`，配置文件权限应为 `0600`，配置文件不得使用符号链接或硬链接；
- `config.json`、本地配置副本、`.env*`、密钥、依赖、日志和运行状态不得提交到 Git。
- 文档、聊天和代码只使用占位符。若真实 `appSecret` 或其他凭据曾暴露在聊天、代码或工单中，应立即在开发者后台重置 App Secret 或撤销授权，不得继续复用。

## 用户级安装位置

| 用途 | 路径 |
| --- | --- |
| 规范配置 | `~/Library/Application Support/LarkBridgeMac/config.json` |
| 自包含程序副本 | `~/Library/Application Support/LarkBridgeMac/app` |
| 队列、去重与恢复状态 | `~/Library/Application Support/LarkBridgeMac/state` |
| 锁和临时运行数据 | `~/Library/Application Support/LarkBridgeMac/runtime` |
| 脱敏运维日志 | `~/Library/Logs/LarkBridgeMac` |
| LaunchAgent | `~/Library/LaunchAgents/com.larkbridge.mac.plist` |
| 建议指定工作目录 | `~/LarkBridgeWorkspace` |
| 关闭 `workspaceEnabled` 时的默认工作目录 | `~/Library/Application Support/LarkBridgeMac/workspace` |
| 交互文件根 | `<工作目录>/lark_file` |
| 入站附件 | `<工作目录>/lark_file/inbox/msg-<随机>/<原文件名>` |

LaunchAgent 标签为 `com.larkbridge.mac`，位于 `~/Library/LaunchAgents/com.larkbridge.mac.plist`。安装器会加载并启动它；以后当前用户登录 macOS 的 Aqua 桌面会话时会自动启动。配置为异常退出后节流重启，正常停止不会被重新拉起，且不向 plist 写入 `appSecret`。[PILOT](docs/PILOT.md) 和自动化验收仍须验证真实登录、重启与单实例行为。

## 日常使用

### 普通文本与续聊

打开本人飞书私聊，直接发送普通文本，桥接就会把任务交给专用工作区中的 Copilot，不需要 `@`，也不需要额外命令。设计目标是以一条可更新的消息或卡片呈现流式结果；流式创建、增量更新或最终更新失败时，应降级为完整最终答复。真实平台限频、重投和卡片行为必须通过试点验证。

`/new` 仍可用，用于开启新的话题上下文，不删除 `lark_file` 或原工作目录中的文件。在飞书 `7.22+` 单聊中，可配置“新建会话”悬浮菜单，其事件 `event_key` 为 `new_session`。还可配置“帮助”菜单，`event_key` 为 `help`；它只返回帮助文本，不调用 Copilot。

### 入站附件

可以单独发图片、`xlsx`、`pptx` 等普通文件，也可以把说明和附件一起发送。富文本消息（`post`）每条最多 5 个附件，每个附件独立保存到 `<工作目录>/lark_file/inbox/msg-<随机>/<原文件名>`。全部保存后，Bridge 将正文与附件路径合并为一轮 JSON 消息交给 Copilot，不转发原始飞书事件、下载密钥或账号标识。桥接不会访问消息中的 URL，也不解析 Office 文件内容。

原有 `<workspace>/inbox` 或工作目录中的其他文件不会被迁移、覆盖或删除。新的交互文件统一进入 `lark_file`。

只有附件、没有文字时，桥接回复“已收到文件”并保留该附件引用，后续消息可继续说“把刚才的文件发给我”等任务，不会立即调用 Copilot。带文字说明的附件继续按当轮任务处理。

本轮统一限制为：**双向单个普通文件均不得超过 20 MiB**。入站超过 20 MiB、文件名越界、符号链接、断流或磁盘写入失败时，该消息应安全失败并清理本次临时产物，不调用 Copilot。

### 回传文件

直接说“如果有 PPT，发过来”即可。Copilot 根据上下文选择一个文件，调用 `send_file_to_chat` 回传到当前私聊。指代不清时应先询问。每轮最多发送一个文件，不需要二次确认。图文消息中的链接标签和代码块可供模型阅读，不单独授予回传权限。

已知相对路径时，也可以单独发以下命令，不经过模型：

```text
/send <lark_file 内相对路径>
```

例如：

```text
/send inbox/msg-<本次实际随机后缀>/周报 1.xlsx
```

尖括号仅用于说明，不得原样输入。附件下载后不会显示或发送工作区路径，也没有旧的“回传此文件请发送”固定回执；通常直接用自然语言说明要取回的文件即可。

规则：

- 路径相对于 `<工作目录>/lark_file`，用 `/` 分隔目录，允许普通空格，不接受反斜杠；
- 不要猜测随机子目录，也不要假定仅凭原文件名即可定位；
- 拒绝绝对路径、`~`、空路径、`..` 越界、目录、符号链接、硬链接、特殊文件和非普通文件；
- 拒绝配置、状态、日志、安装目录、`.git`、密钥、证书和 `.env*` 等受保护内容；
- 双向单文件上限均为 `20 MiB`；
- 成功时只回传普通文件；失败时仅返回脱敏错误类别；
- Copilot 输出、附件文本或其他消息中的 `/send` 不会触发回传。

## 状态、卸载与排障

查看状态：

```bash
./scripts/status-mac.sh
```

状态命令输出一行 JSON 并返回以下退出码：

| 退出码 | 状态 | 含义 |
| --- | --- | --- |
| `0` | `healthy` | 安装、配置、单实例、前提和运行状态正常 |
| `2` | `degraded` | 已安装但至少一项检查未通过 |
| `3` | `not_installed` | 尚未安装 |
| `1` | 错误 | 参数、平台、Node 或执行环境错误 |

`./scripts/install-mac.sh --status` 与状态脚本等价。状态脚本不接受额外参数。
安装和卸载成功返回 `0`；参数、平台、Node、权限或执行环境错误返回 `1`。

默认卸载会停止并移除 LaunchAgent 与安装副本，保留 `config.json`、`state`、`runtime`、日志和用户工作区：

```bash
./scripts/uninstall-mac.sh
```

`--purge` 会在默认卸载基础上额外删除 `config.json`、`state`、`runtime` 和 `~/Library/Logs/LarkBridgeMac`；若应用数据目录已空则一并移除：

```bash
./scripts/uninstall-mac.sh --purge
```

默认卸载和 `--purge` 都绝不删除 `<工作目录>/lark_file`、旧 `<workspace>/inbox` 或用户的普通文件，也不修改源仓库、全局 npm 或其他 LaunchAgent。

按 PRD 的统一安装入口，也支持以下兼容调用形式：

```bash
./scripts/install-mac.sh --status
./scripts/install-mac.sh --uninstall
./scripts/install-mac.sh --uninstall --purge
```

排障时优先查看状态 JSON 的布尔值、版本、计数、枚举类别、标准输出 `~/Library/Logs/LarkBridgeMac/stdout.log` 和标准错误 `~/Library/Logs/LarkBridgeMac/stderr.log`。不要输出完整配置、消息正文、附件名、完整 `open_id`、Copilot 凭据或原始响应体。

## 安全与数据外发

- 飞书侧会接收消息、事件和回传文件；
- Copilot 侧会把完成任务所需的提示、工作区文本和经允许的上下文发送到 GitHub Copilot 或其配置的模型服务；
- 桥接自身不建设云端中转服务，也不向消息或模型提供的任意地址发起请求；
- Copilot CLI 复用当前 Mac 用户的登录态，因此“设置工作目录”不能自动等同于安全沙箱。若 Copilot 实际能力无法把文件和命令访问限制在专用工作区，应停止试点并重新设计，而不是通过全权限参数绕过。
- 任何真实“支持/保证”结论都应以自动化测试和 [真机试点](docs/PILOT.md) 的脱敏记录为准。

## 文档

- [飞书企业自建应用配置与灰度排障](docs/FEISHU.md)
- [真机试点与验收方案](docs/PILOT.md)
- [员工智能体安装指引](docs/INSTALL_AGENT.md)
- [长期路线图](docs/ROADMAP.md)
- [产品需求文档](docs/PRD.md)
