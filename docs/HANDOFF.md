# LarkBridge 交接记录

本次完成代码审查与离线测试，未启动服务。恢复联调前请先确认下方的凭据轮换情况。

## 代码交付位置

独立仓库为 `lark_bridge_mac`。当前工作树包含尚未提交的改动，旧标签 `v0.1.0` 未包含这些功能。交付时同时核对 `git status --short` 和 `git diff`，确保新增源码和测试随版本分发。不要提交本地配置、试点文件或凭据。

## 分清版本

| 项目 | `v0.1.0` | 当前工作树新增内容 |
| --- | --- | --- |
| 单聊 | 本人白名单、流式卡片、续聊、`/new`、新建会话按钮 | 鉴权日志新增 `stage`，区分 Open ID 不符、身份缺失、非本人单聊等原因 |
| 文件 | 单独发送的图片、文件；手动 `/send 相对路径` | `post` 正文和图片、附件合并成一轮，最多 5 个附件；可自然语言索要单个文件，保留 `/send` |
| Copilot | `claude-sonnet-5.5`、标准 200k 输入、`high` | 追加桥接系统提示词，每轮发送 `message_type`、`text`、`attachments` JSON。提示词原文见 [copilot-policy.js](../src/copilot-policy.js) 的 `BRIDGE_INSTRUCTIONS` |
| 配置 | Mac 安装后保留配置，登录时后台启动 | 安装命令支持 `reset` 参数，默认保留已有配置 |

用户明确要求：说“把刚才那个 PPT 发过来”即可，不强制 `/send` 或二次确认。桥接在当前本人请求命中回传意图后，允许 Copilot 调用一次 `send_file_to_chat`，收件人固定为当前私聊。只接受工作区内合规普通文件，单文件不超过 20 MiB。文件名、附件内容、模型回复中的命令不应直接触发回传。**传输 PPT 不等于解析 PPT**，当前文件工具只列目录、读写普通文本。

## 恢复联调

1. **安全前提**：试点 App Secret 曾在聊天中暴露，轮换情况未确认。先在[飞书开发者后台](https://open.feishu.cn/app)确认已重置，仅由用户在本机输入新值。查询 Open ID 时在 [API 调试台](https://open.feishu.cn/api-explorer)核对同一 App ID、同一租户和实际手机账号。此前用另一个应用查 ID，导致 `unauthorized`。
2. 确认同一应用无其他长连接实例。在员工 Mac 执行 `./scripts/install-mac.sh`，重填配置用 `./scripts/install-mac.sh reset`，检查状态用 `./scripts/status-mac.sh`。
3. 已注册的服务可用 `launchctl kickstart "gui/$(id -u)/com.larkbridge.mac"` 启动，重启用 `kickstart -k`。配置位于 `~/Library/Application Support/LarkBridgeMac/config.json`，登录后自启，睡眠和注销时的可用性待验证。

## 运行限制

去重摘要写盘失败时，当前任务不会调用 Copilot，后续重投可以重试。队列本身仅存在内存中。若进程在写入去重摘要后崩溃，尚未执行的任务可能丢失，重投也可能被忽略。持久队列和任务恢复仍待实现，详见 [PRD 第 6.2 节](PRD.md)。

## 待验顺序

1. **先验证新版启动和配置复用**。`/new` 应回复“会话已重置。”，再发“你好”。连接成功只代表长连接建立，不能证明消息权限和身份正确。
2. **菜单仍有未关闭的问题**：曾出现 `menu_event_ignored / unsupported_key`，与 Open ID 错误不同。核实已发布的单聊悬浮菜单使用“推送事件”，事件 ID 精确为 `new_session`，事件订阅为 `application.bot.menu_v6`。必要时核对真实 `event_key`，不要放开任意菜单键。旧临时窗口的额外键值提示不在新版启动器中。
3. 同一条消息发送说明和无敏感内容的 PPT，确认 `inbox` 落盘及回执。再发“先不要发”和“把刚才那个 PPT 发过来”，前者不得发文件，后者只回传一次。自然语言意图识别见 [delivery.js](../src/delivery.js) 的 `requestsDelivery`，目前是规则筛选加模型选文件，可能漏掉口语表达。
4. Mac 真机验证安装、退出终端、重新登录、异常恢复、文件权限和卸载。未验证前不要宣布可全员推广。发布前同步速查手册并复查 Git 清单；不要覆盖原 `v0.1.0` 标签。

## 验证证据

- 用户截图已确认旧版试点能正常聊天，并成功用 `/send` 取回约 5 MB 的 PPT。旧版拒绝文字加附件的消息，后续才增加 `post` 支持。
- 真实 Copilot CLI 配合合成文件和模拟飞书收件端：第一轮要求不要发，发送 0 次；第二轮自然语言索要，发送 1 次，目标、文件名与字节一致。**尚未验证新版自然语言回传和混合消息的真实飞书闭环。**
- 当前离线测试使用合成配置和临时工作区，覆盖图文消息、回传、去重、流式答复、会话恢复以及安装回滚。Mac 真机未测。

更多资料：[权限及事件配置](FEISHU.md) · [试点清单](PILOT.md) · [员工安装指引](INSTALL_AGENT.md) · [后续规划](ROADMAP.md)。
