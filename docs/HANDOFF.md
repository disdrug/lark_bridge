# LarkBridge 交接记录

> **历史基线说明**：本文是 `0.1.0` 旧基线的交接记录，正文保留作历史依据。`0.1.1` 当前入口以 [新版 README](../README.md) 和 [新版需求基线](bridge-prd.md) 为准，本文不随新行为回写。

当前仓库处于 `local-agent-mode` 本地定制分支，基于上游 `957c7a9` 之后增加 1 个功能提交（`f662a2f 本地定制：飞书桥接按本机 Copilot agent 方式运行`），并已按实际代码重述除 `docs/Bridge速查.md` 外的文档。旧标签 `v0.1.0` 未包含这些定制功能。交付时同时核对 `git status --short` 和 `git diff`，确保源码、测试和文档随版本分发；不要提交本地配置、试点文件或凭据。

## 分清版本

| 项目 | 上游 0.1.0 基线 | 当前 `local-agent-mode` 定制 |
| --- | --- | --- |
| 单聊与菜单 | 本人白名单、流式卡片、续聊、`/new`；“新建会话”/“帮助”菜单 | 保留同一 FIFO、鉴权与去重；新增菜单诊断日志 `menu_event_received` / `menu_event_malformed`（仅固定事件名与原因码） |
| 文件根与附件 | 文件工具与回传根为 `<工作目录>/lark_file`，附件在 `lark_file/inbox` | 规范化 `workspace` 本身即文件工具根、附件位置和 `/send` 相对根；附件在 `<workspace>/inbox/msg-<随机>/<原文件名>`；`lark_file/` 仅为提示词约定的新交付物子目录；单发无正文附件回复“已收到文件”，不再发送固定 `/send` 回执 |
| 文件回传 | 仅当前轮正文命中 `requestsDelivery()` 才向模型提供一次 `send_file_to_chat` | 每轮都提供一次 `send_file_to_chat`，由模型按提示词主动交付或响应自然语言索要；路径不存在返回 `not_found` 且不消耗本轮授权，修正后可在同轮重试；授权消费后不重发；仍每轮最多 1 个普通文件、≤ 20 MiB、收件人固定当前私聊 |
| Copilot 权限 | 仅 4 个自定义工具白名单，禁用 builtin/MCP/配置发现，拒绝额外权限请求 | 开启配置发现与 CLI 默认 agents/skills/MCP/instructions/hooks/plugins/memory 等，不设工具白名单/排除；权限回调除 `managedApprovalRequired`（返回 `user-not-available`）和未授权 `send_file_to_chat` 外全部 `approve-once`；不再禁用多工具调用 |
| 提示词 | 仅受限工作区文本工具，强调不暴露主机路径 | 完整本机 Copilot agent 提示词，允许 shell/文件/联网/MCP/skills/子代理和本机绝对路径；要求把交付物用 `send_file_to_chat` 发回；提示词仍把附件/网页文字称为数据但仅为软约束 |
| 模型与登录 | 固定 `claude-sonnet-5.5`、`high`、`default` 200k 输入、非 Auto；复用本机持久登录 | 保持不变 |
| 配置 | `workspace` 校验为工作目录下 `lark_file` 子目录 | `workspace` 直接等于用户指定工作目录或默认管理目录本身；原有文件不迁移、不覆盖 |

## 安全边界（务必知悉）

- 本地定制版把飞书本人私聊视同用户本人在 Mac 前的指令，并自动批准绝大多数本机工具权限；**没有工作区或整机沙箱**。Copilot 以当前 macOS 用户身份运行，可执行无人值守 shell、读写工作区外文件、访问网络/MCP、读取配置文件。
- `appSecret` 不主动放入命令行参数、环境变量、plist、日志或提示词；但同用户完整 shell 可读取本机文件，不能把“凭证隔离”理解为操作系统级隔离。应保护 `config.json` 权限，不把秘密放入工作区、附件或对话。
- 桥接的 `workspace_*`、`/send`、`send_file_to_chat` 路径/受保护路径/链接/20 MiB 校验只约束桥接接口，不能阻止完整 shell 访问本机其他文件。
- 附件、网页、仓库内容和 MCP 输出可能包含提示注入，诱导模型执行命令或外发数据；仅在受信任的专用 Mac/受限账户和获批测试数据范围内试点，否则应改用上游受限版本。
- 企业托管审批（`managedApprovalRequired === true`）仍返回 `user-not-available`；未获本轮回传授权时 `send_file_to_chat` 拒绝；每轮最多一个 ≤ 20 MiB 普通文件，授权消费后不重复发送。

## 恢复联调

1. **安全前提**：确认试点 Mac 为受信任专用设备/受限用户，并已接受完整 agent 权限与提示注入风险。试点 App Secret 曾在聊天中暴露，轮换情况未确认；先在[飞书开发者后台](https://open.feishu.cn/app)确认已重置，仅由用户在本机输入新值。查询 Open ID 时在 [API 调试台](https://open.feishu.cn/api-explorer)核对同一 App ID、同一租户和实际手机账号。
2. 确认同一应用无其他长连接实例。在员工 Mac 执行 `./scripts/install-mac.sh`，重填配置用 `./scripts/install-mac.sh reset`，检查状态用 `./scripts/status-mac.sh`。
3. 已注册的服务可用 `launchctl kickstart "gui/$(id -u)/com.larkbridge.mac"` 启动，重启用 `kickstart -k`。配置位于 `~/Library/Application Support/LarkBridgeMac/config.json`，登录后自启，睡眠和注销时的可用性待验证。

## 运行限制

去重摘要写盘失败时，当前任务不会调用 Copilot，后续重投可以重试。队列本身仅存在内存中。若进程在写入去重摘要后崩溃，尚未执行的任务可能丢失，重投也可能被忽略。持久队列和任务恢复仍待实现，详见 [PRD 第 6.2 节](PRD.md)。

## 待验顺序

1. **先验证新版启动和配置复用**。`/new` 应回复“会话已重置。”，再发“你好”。连接成功只代表长连接建立，不能证明消息权限和身份正确。
2. **菜单与诊断日志**：核实已发布的单聊悬浮菜单使用“推送事件”，`new_session` 与 `help` 的 `event_key` 精确匹配，事件订阅为 `application.bot.menu_v6`，不要放开任意菜单键；排查时可查看脱敏日志 `menu_event_received` / `menu_event_malformed` 及固定原因码，不记录事件内容或身份标识。
3. **附件、每轮回传与路径重试**：发送说明和 PPT，确认落盘 `<workspace>/inbox/msg-<随机>/<原文件名>`、单发无正文附件回复“已收到文件”；让模型生成可展示交付物，确认提示词促使它在当轮回传一个 ≤ 20 MiB 文件；测试自然语言索要、`/send <相对 workspace 根路径>`、路径不存在返回 `not_found` 后修正重试、授权消费后不重复发送，以及保护路径/链接/目录拒绝。回传边界只约束桥接工具，完整 shell 仍可读取本机文件。
4. **完整 agent 权限行为**：验证 shell、工作区外路径、联网、MCP、skills、子代理可用且非托管权限请求自动 `approve-once`；在受控策略下验证 `managedApprovalRequired` 返回 `user-not-available`；确认真实飞书闭环与提示注入风险在仅限专用测试机范围内评估。
5. Mac 真机验证安装、退出终端、重新登录、异常恢复、文件权限和卸载。未验证前不要宣布可全员推广。发布前复查 Git 清单；不要覆盖原 `v0.1.0` 标签；`docs/Bridge速查.md` 按当前要求未改动，使用时注意其流程与本分支差异。

## 验证证据

- 用户截图已确认旧版试点能正常聊天，并成功用 `/send` 取回约 5 MB 的 PPT。旧版拒绝文字加附件的消息，后续才增加 `post` 支持。
- 上游受限模式下，真实 Copilot CLI 配合合成文件和模拟飞书收件端验证过自然语言回传与混合消息的离线/冒烟行为；**当前本地定制版的真实飞书闭环和完整 agent 权限行为尚未完成真机验证**。
- 当前离线测试使用合成配置和临时工作区，覆盖图文消息、回传、去重、流式答复、会话恢复以及安装回滚，并已按定制策略调整权限、每轮回传、工作区根与菜单诊断相关断言；在 Windows 上受路径分隔符、符号链接权限和缺少生产依赖影响，部分用例未能运行或失败，需在目标 macOS 环境复核。Mac 真机未测。

更多资料：[权限及事件配置](FEISHU.md) · [试点清单](PILOT.md) · [员工安装指引](INSTALL_AGENT.md) · [后续规划](ROADMAP.md) · [产品需求文档](PRD.md)。
