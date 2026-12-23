# 员工智能体安装指引

本文件只用于指导员工本机上的智能体协助安装 LarkBridge for Mac。它不是开发任务书，不授权修改产品范围、PRD、代码、测试、脚本或其他文档。

## 安装目标

在员工当前登录的 Mac 上，把已经 clone 的 `lark_bridge_mac` 安装为用户级 LaunchAgent `com.larkbridge.mac`，随后用状态脚本确认：

- 安装副本位于 `~/Library/Application Support/LarkBridgeMac/app`；
- 规范配置位于 `~/Library/Application Support/LarkBridgeMac/config.json`；
- LaunchAgent 位于 `~/Library/LaunchAgents/com.larkbridge.mac.plist`；
- 日志目录位于 `~/Library/Logs/LarkBridgeMac`；
- 桥接只有一个运行实例；
- 配置、工作区、Copilot 登录探测和运行状态符合安装器报告。

安装完成后，把使用说明交给员工本人。不要在对话中索取、展示或转发任何秘密。

## 硬性禁止项

在本安装任务中，严禁：

1. 读取、打印、复制、上传或提交 `config.json`、`--config` 源文件、`.env*`、密钥、证书或其他凭据内容。
2. 读取 macOS 钥匙串、浏览器 Cookie、Copilot 配置、Copilot 令牌或 GitHub 登录状态文件。
3. 要求员工把 `appSecret`、`appId`、完整 `open_id`、Copilot 令牌或配置内容粘贴到聊天、工单或日志。
4. 使用 `sudo`、写入 `/Library` 或 `/System`、创建系统级 LaunchDaemon、修改全局 npm 或系统安全设置。
5. 修改 `docs/PRD.md`、源码、脚本、测试、依赖、锁文件、Git 历史或其他人的文件。
6. 为通过安装而关闭 TLS 校验、放宽目录权限、改用未锁定依赖、运行原生编译或绕过安装器检查。
7. 修改代码、配置或脚本去改变桥接的权限策略，绕过 `managedApprovalRequired` 返回 `user-not-available` 的托管审批约束或未授权 `send_file_to_chat` 拒绝，或使用 `--allow-all-tools`、`--yolo` 等额外全权限命令行选项。注意：当前本地定制分支本身会在会话权限回调中自动批准绝大多数请求，安装智能体不得额外扩大或削弱该设计，只负责如实说明风险。
8. 在未经员工明确要求时执行卸载、`--purge`、删除工作区或清理用户文件。
9. 把桥接自带工具宣传为可以解析、生成或编辑二进制 Office/图片文件。桥接内置的 `workspace_*` 工具只提供工作区目录列表与普通文本读写；完整 agent 是否调用本机 shell 或其他工具处理这些文件取决于本机环境，桥接不作保证。
10. 复述或继续使用已暴露的凭据；若员工把真实 `appSecret` 等发到聊天、代码或工单，立即停止安装并提醒其到开发者后台重置或撤销授权，不复述该值。

## 第一步：只读确认运行前提

在仓库根目录执行不含秘密的版本检查：

```bash
sw_vers
node -v
copilot --version
```

判定条件：

- Node.js 必须为 `22.12.0` 或更高版本；
- 必须能找到正式 GitHub Copilot CLI，且版本支持协议 4；项目已核对 `1.0.128` 使用协议 4，安装器与状态命令会探测协议和登录前提；
- 员工应已通过该本地 CLI 完成本机持久登录，不能依赖临时 shell 环境变量中的令牌；
- 运行时应使用当前本地 CLI，不切换到旧 SDK 路径。
- 员工账号应有权使用本地 CLI 目录已核准的 `claude-sonnet-5.5`；桥接按标准档 200k 输入预算、`high` 推理显式配置新建和恢复会话。无权时报告安全失败，不改用其他模型或 CLI 全局设置绕过。

如果 Copilot CLI 缺失或版本过旧，停止安装并向员工提供官方文档，不要自行读取登录状态文件。官方安装/更新命令为：

```bash
npm install -g @github/copilot
```

官方链接：

- <https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli>
- <https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli>
- <https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference>

## 第二步：由员工完成 Copilot 持久登录

如果员工尚未登录，请员工在自己的终端运行：

```bash
copilot login
```

也可以先运行 `copilot`，再执行 `/login`，按浏览器或设备码流程完成授权。智能体不得代替员工在聊天中收集令牌，也不得导出或转述登录凭据。

登录完成后，安装器只负责探测“是否满足持久登录前提”，不应把任何令牌内容写入 LarkBridge 配置、状态、日志或 plist。

## 第三步：准备飞书应用配置

配置必须由 IT 或员工通过安全渠道准备，并满足以下条件：

- 是已配置机器人、事件订阅、权限、可用范围并完成发布审核的企业自建应用；
- `appId` 与 `appSecret` 属于该独立应用；
- `allowedOpenIds` 只包含同一个应用下的本人唯一 `open_id`。员工可在 API 调试台选中同一企业自建应用，通过“发送消息”的 `receive_id_type=open_id` 快速复制本人值；该路径不需要额外通讯录权限，也不得复用其他应用或 Aily/PersonalAgent 的值；
- 首次配置可填写 `workspaceEnabled: false` 且省略 `workspace`，此时使用 `~/Library/Application Support/LarkBridgeMac/workspace` 默认目录；开启或旧配置省略开关时，`workspace` 是绝对路径，建议为专用的 `~/LarkBridgeWorkspace`；
- 规范化后的 `workspace` 本身就是 Copilot 工作目录、文件工具根、入站附件位置和 `/send` 相对根，不再强制其下的 `lark_file` 子目录；入站附件位于 `<workspace>/inbox/msg-<随机>/<原文件名>`；提示词约定新交付物默认放在 `<workspace>/lark_file/`；原有工作目录文件不迁移、不覆盖；
- 安装前应确认该 Mac 是受信任的专用测试设备或受限账户，并已接受完整本机 agent 权限、自动批准非托管请求和提示注入风险；不要部署到存放敏感资料的主力机；
- 若 Copilot CLI 不在自动探测位置，可选 `copilotPath` 填写其绝对路径；该字段不是秘密，但仍不应通过聊天传输配置内容；
- 不包含未知字段，不使用占位值。

智能体不得读取配置内容核对秘密。它可以确认“规范配置文件是否已存在”或“用户是否提供了 `--config` 的本地路径”，但不得执行 `cat`、`Get-Content`、`jq`、环境变量导出或其他会回显内容的方式。

如果配置尚未准备，停止安装，并让员工先按 `docs/FEISHU.md` 完成飞书侧配置。

## 第四步：运行安装器

在 `lark_bridge_mac` 仓库根目录选择一种方式。

智能体代为打开终端进行交互式安装（成功后自动关闭窗口，失败时保留窗口并提示）：

```bash
./scripts/install-mac.sh --terminal
```

员工已在自己终端中时也可直接运行：

```bash
./scripts/install-mac.sh
```

安装器会在询问任何 `appId`、`appSecret` 或 `open_id` 之前先检查 Copilot CLI 的协议和登录状态；未登录时会在终端提示运行 `copilot login` 并退出，不会继续收集配置。

预配配置安装：

```bash
./scripts/install-mac.sh --config /secure/local/config.json
```

要求：

- 不使用 `sudo`；
- 仅在 macOS 当前普通用户下运行；脚本会拒绝 `root`，无需系统级 LaunchDaemon；
- 不把 `appId`、`appSecret` 或配置内容放进额外命令行参数；
- 交互式秘密输入必须由员工在看到终端时直接完成，智能体不得读取、记录或自动填充秘密输入；
- 首次交互配置先询问 Copilot CLI 路径并检查登录状态，再询问应用信息；会询问“使用指定的 Copilot 工作区？[Y/n]”：回车或 `Y` 继续填写目录，`n` 使用系统应用数据目录下的私有默认目录且不再追问路径；
- 将 `/secure/local/config.json` 仅作为本地路径传给安装器，不读取或展示文件内容；
- `--config` 必须使用绝对路径；只允许运行仓库中的 `scripts/install-mac.sh`（智能体代开终端时使用 `--terminal`）完成安装，不自行复制秘密、不手工改 plist、不绕过脚本。

如果规范配置已经存在且未传 `--config`，安装器默认保留现有配置，不重新追问；首次安装且配置不存在时才进入交互式询问。

## 第五步：检查安装状态

安装完成后运行：

```bash
./scripts/status-mac.sh
```

命令返回 `0` 表示健康、`2` 表示已安装但降级、`3` 表示尚未安装；参数、平台、Node 或执行环境错误返回 `1`。脚本同时输出一行 JSON 状态。

向员工汇报时只保留安全字段：

- 已安装/未安装；
- 安装版本；
- LaunchAgent 已加载/未加载；
- 是否单实例运行；
- Node 与 Copilot CLI 版本；
- Copilot 登录探测为真/假；
- 长连接在线/离线及脱敏错误类别；
- 配置、权限和工作区校验为通过/未通过；
- 日志目录是否有效。

不要把完整配置、消息正文、附件名、完整 `open_id`、原始错误堆栈或任何令牌放入回复。如果状态命令意外出现疑似秘密，立即停止转述，仅告知员工“状态输出包含敏感值，安装验证未通过”，不要复现该值。

安装成功的最低条件是：状态命令报告安装存在、配置和工作区校验通过、Copilot 满足前提、LaunchAgent 已加载且没有多实例。真实联调和故障场景仍须按 `docs/PILOT.md` 验证，不能仅凭安装成功宣称产品验收通过。

## 第六步：向员工交接使用方式

安装和状态检查完成后，只向员工说明：

- 打开与机器人的本人飞书私聊，直接发送文本即可提交任务；正常对话不需要 `@`，也不需要命令；
- 入站附件保存到 `<workspace>/inbox/msg-<随机>/<原文件名>`，每条消息使用独立随机子目录避免重名，双向单文件上限均为 `20 MiB`；原有工作区文件保持不动；
- 单发附件会收到“已收到文件”，后续可直接说“把刚才的文件发给我”；带说明的附件会与正文一起处理。系统不再发送带固定 `/send` 路径的下载回执；
- 飞书 `7.22+` 单聊可配置两颗悬浮菜单：“新建会话”对应推送事件键 `new_session`，执行与 `/new` 相同的逻辑；“帮助”对应 `help`，返回可用操作说明。`/new` 与 `/send` 文字命令仍可用；
- 每轮模型都会获得一次 `send_file_to_chat` 授权，可主动把交付物发回当前私聊，也可响应“把刚才的文件发给我”等自然语言；每轮最多一个普通文件，`/send` 路径相对 `<workspace>` 根（新交付物按提示词约定通常在 `lark_file/` 下）；
- **本机完整 agent 权限**：Copilot 可使用全部工具（shell、文件读写、联网、MCP、skills、子代理等）并开启本机配置发现；除企业托管审批（`managedApprovalRequired`）返回 `user-not-available` 和未授权回传被拒绝外，权限请求会自动批准，没有工作区或整机隔离，需要用户自行承担专用 Mac 风险；
- 桥接自带工具不内置 Office/图片解析，只提供工作区根目录列表和普通文本读写；完整 agent 可能使用本机工具处理或生成文件，但不能表述为桥接保证能力；
- 日志和状态命令不会回显秘密，但仍不要把敏感内容发送给智能体聊天；完整 shell 可读取当前用户可访问的本机文件，请不要把秘密放入工作区或对话。

## 失败处理

遇到失败时，智能体只能汇报：

- 失败发生在哪个安装阶段；
- 安装器返回的脱敏错误类别；
- 需要员工或 IT 修复的具体前提。

禁止通过放宽权限、删除保护检查、关闭 TLS、改脚本、读取凭据、重复安装未锁定依赖或手工补写状态来“修复”问题。问题超出本安装边界时，停止操作并交给员工或 IT。
