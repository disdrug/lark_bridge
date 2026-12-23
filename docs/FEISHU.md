# 飞书企业自建应用配置与灰度排障（0.1.2）

本文面向 IT、试点负责人和应用所有者，说明 LarkBridge for Mac `0.1.2` 所需的飞书侧配置、发布顺序、权限、菜单、会话卡片和升级兼容。开放平台界面和限制可能更新，发布前应以文中列出的官方页面为准。

> 权限口径：本版运行时仍只需 5 项应用身份 API Scope。菜单响应动作“发送文字消息”只产生普通私聊消息，不增加菜单权限。普通菜单不依赖旧事件 `application.bot.menu_v6`，`/sessions` 卡片按钮则要求单独订阅 `card.action.trigger`。

## 0. 0.1.2 最少准备清单

- **应用**：创建独立企业自建应用，开启机器人能力。首次绑定前，把应用可用范围限制为本人。
- **权限**：批量申请 5 项应用身份 Scope，不额外申请群聊权限。
- **长连接事件**：必须先让本地客户端在线，再保存“使用长连接接收事件”并添加 `im.message.receive_v1`。
- **卡片回调**：需要点击 `/sessions` 卡片中的翻页、查看记录或继续按钮时，另在长连接中添加“卡片回传交互 `card.action.trigger`”。只发送和阅读卡片时可先不订阅，但按钮操作不可用。
- **菜单**：在机器人自定义菜单中选择**可切换菜单**，菜单名称直接填写“新建会话”和“切换会话”，响应动作选择**发送文字消息**。无需另外填写发送内容，Bridge 分别按 `/new` 和 `/sessions` 处理。该菜单不占输入框上方空间。
- **发布**：改动权限、事件、菜单或可用范围后，创建应用版本，提交企业管理员审核并完成线上发布。
- **员工侧**：完成正式 Copilot CLI 的持久登录。新装不再填写本人 `open_id`，由本人发送第一条有效私聊完成自动绑定和持久化。
- **风险边界**：本地 Agent 模式会开放完整本机工具和自动批准绝大多数权限，飞书私聊等同本机高权限入口。只能在受信任的专用 Mac、受限账户和获批数据范围内试点。

## 1. 应用与机器人类型

- 本项目使用**企业自建应用机器人**。企业自建应用可以配置应用身份权限、机器人能力和长连接事件。
- 飞书群设置中的自定义 Webhook 机器人通常只能单向推送，不能替代私聊事件和会话能力。
- 飞书公开定义的应用类型是企业自建应用和商店应用。一键创建智能体应用入口、`PersonalAgent` 或其他注册参数不构成第三种应用类型，也不能把不同应用的 `appId`、`appSecret` 或 `open_id` 混用。

官方链接：

- [应用概述](https://open.feishu.cn/document/platform-overveiw/overview?lang=zh-CN)
- [机器人概述](https://open.feishu.cn/document/client-docs/bot-v3/bot-overview?lang=zh-CN)

## 2. 部署与绑定原则

### 2.1 一人一独立应用

每位员工使用独立的 `appId`、`appSecret` 和飞书应用。不要共享凭据，不要把应用借给同事，也不要把多人加入同一机器人私聊。需要多人使用时，应另行设计身份路由和权限边界。

`appSecret` 不得进入聊天、工单、截图、仓库、命令行参数、环境变量、plist 或日志。若秘密曾暴露，应立即在开发者后台重置 App Secret 或撤销授权。

### 2.2 一台 Mac 一实例

飞书长连接在同应用的多个客户端之间分发事件。两台 Mac 同时运行同一应用会随机丢消息或争抢绑定。

- 不要在两台 Mac 上运行同一个应用。
- 不要同时保留终端调试实例和 LaunchAgent 实例。
- 同一员工在不同 Mac 上使用时，为每台 Mac 准备不同飞书应用，并分别完成绑定。
- 状态异常时先停止额外实例，不要把同一应用迁移到另一台 Mac 后继续保留旧实例。

### 2.3 新装首聊自动绑定

新装配置省略 `allowedOpenIds` 或填写空数组时：

1. 应用可用范围先只保留预期的本人。
2. 本人安装完成后，在机器人私聊中发送第一条有效消息，例如“你好”或 `/new`。
3. 桥接校验消息来自飞书用户、属于单聊，并且消息类型和内容有效后，把该发送者绑定为当前应用唯一用户，立即写入本机私有状态。
4. 后续只处理该绑定用户的本人私聊。其他用户、群聊、机器人消息、无效消息和旧菜单事件不能触发或抢占绑定。

绑定成功后，自动绑定状态随 `appId` 保存。请始终限制应用可用范围，防止非本人先发消息。若误绑定，需要停止实例、按受控流程清理桥接绑定状态，再由本人重新发送首条有效私聊。

旧配置继续兼容：`allowedOpenIds` 中保留一个同一应用下的本人 `open_id` 时，桥接固定使用该身份，不回退到自动绑定。

## 3. 创建应用并开启机器人

1. 使用正确企业租户登录[飞书开发者后台](https://open.feishu.cn/app)。
2. 创建**企业自建应用**。
3. 在“应用能力”中添加并开启**机器人**。
4. 在凭证页面取得 `appId` 与 `appSecret`，只通过安全渠道写入本机配置。
5. 创建版本时把可用范围先限制为本人，完成发布。
6. 保持本地 Bridge 在线后，再配置并保存长连接事件。

正式试点前应确认应用所有者、协作者、可用范围和发布权限符合企业 IT 管理要求。

## 4. 身份与 Open ID 兼容

Open ID 是用户在某一个飞书应用内的身份，统一以 `ou_` 开头。同一用户在不同应用中的 Open ID 不同。

新装默认不需要员工手工获取 `open_id`。桥接通过首条有效私聊事件中的同应用发送者身份完成绑定。

只有以下场景仍需本人 Open ID：

- 沿用旧版配置并需要固定 `allowedOpenIds: ["ou_..."]`。
- 排障时核对历史配置是否混用了其他应用的身份。

需要使用旧固定身份模式时，可在同一应用的 API 调试台通过“发送消息”的 `receive_id_type=open_id` 快速复制本人值，不需要申请通讯录权限。只有改用通讯录 `batch_get_id` 查询时才需要另评 `contact:user.id:readonly`。不要把昵称、邮箱、手机号、User ID、Union ID、其他应用或 Aily/PersonalAgent 的值写入 `allowedOpenIds`。

官方链接：

- [如何获取用户的 Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid?lang=zh-CN)
- [如何获取不同的用户 ID](https://open.feishu.cn/document/platform-overveiw/basic-concepts/user-identity-introduction/open-id?lang=zh-CN)
- [通过手机号或邮箱获取用户 ID](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/contact-v3/user/batch_get_id)

## 5. 权限与事件

### 5.1 应用身份 API Scope

本版仍使用 5 项应用身份 Scope：

| 能力 | 当前调用 | 需要申请的 Scope | 说明 |
| --- | --- | --- | --- |
| 接收本人私聊 | `im.message.receive_v1` | `im:message.p2p_msg:readonly` | 仅单聊消息事件，不申请群聊读取权限 |
| 发送文本、交互卡片或文件 | `im.v1.message.create` | `im:message:send_as_bot` | 以应用机器人身份发送消息 |
| 下载入站图片或文件 | `im.v1.messageResource.get` | `im:message:readonly` | 当前资源下载端点接受的最窄现行 Scope |
| 回传本机文件 | `im.v1.file.create` | `im:resource` | 用户自然语言请求或 Copilot 工具回传文件时使用 |
| 流式卡片创建、更新和结束 | `cardkit.v1.card.create`、`cardElement.content`、`card.settings` | `cardkit:card:write` | 三项 CardKit 写接口共用一个 Scope |

在开发者后台进入目标应用的“权限管理”，使用“批量导入/导出权限”提交以下 JSON：

```json
{
  "scopes": {
    "tenant": [
      "im:message.p2p_msg:readonly",
      "im:message:send_as_bot",
      "im:message:readonly",
      "im:resource",
      "cardkit:card:write"
    ],
    "user": []
  }
}
```

说明：

- 批量导入只新增权限，不会自动移除历史多余权限，发布前应人工审计。
- 菜单响应动作“发送文字消息”不增加 API Scope。
- `card.action.trigger` 是事件订阅项，不在上述 API Scope JSON 中。普通菜单发文字只需消息通道，点击卡片按钮必须另行订阅该事件。
- `/send` 用户命令已取消，`im:resource` 只用于模型或当前轮次授权下的文件上传。
- 若采用旧 `allowedOpenIds` 并通过通讯录接口按邮箱或手机号查 ID，才另评 `contact:user.id:readonly`。

官方接口文档：

- [接收消息事件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive)
- [发送消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create)
- [获取消息中的资源文件](https://open.feishu.cn/document/server-docs/im-v1/message/get-2?lang=zh-CN)
- [上传文件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/file/create)
- [创建卡片实体](https://open.feishu.cn/document/server-docs/cardkit-v1/card/create)
- [流式更新文本](https://open.feishu.cn/document/server-docs/cardkit-v1/card-element/content)
- [更新卡片实体配置](https://open.feishu.cn/document/server-docs/cardkit-v1/card/settings)

管理员应特别评估 `im:message:readonly`。它用于下载入站附件，官方描述覆盖单聊和群组消息读取。若不接受该只读权限，应停用入站附件能力，不能用不满足接口要求的 Scope 替代。

### 5.2 需要订阅的事件

**普通消息通道，必需**：

- `im.message.receive_v1`

它承载所有普通私聊文字、图片、文件，也承载可切换菜单“发送文字消息”发出的“新建会话”“切换会话”，以及手动发送的 `/new`、`/sessions`。身份、绑定、命令和任务处理都由普通消息事件进入。

**卡片回传交互，按需但按钮操作必需**：

- 卡片回传交互 `card.action.trigger`

只有订阅该事件并完成版本发布后，`/sessions` 卡片中的翻页、查看记录和继续按钮才可用。它必须配置为长连接接收，不需要开放入站回调地址。未订阅时仍可发送 `/sessions` 查看返回的卡片，但点击按钮不会执行桥接操作。

**旧菜单事件，不再需要**：

- `application.bot.menu_v6` 属于旧悬浮菜单“推送事件”链路。本版改用可切换菜单的“发送文字消息”响应动作，不再要求订阅该事件。

旧菜单无响应、旧构建判断、平台日志和验证步骤见 [旧菜单按钮链路诊断](button-diagnosis.md)。

## 6. 可切换菜单配置

本版菜单固定提供两个文字项：

| 菜单名称 | 响应动作 | Bridge 等价命令 |
| --- | --- | --- |
| 新建会话 | 发送文字消息 | `/new` |
| 切换会话 | 发送文字消息 | `/sessions` |

配置步骤：

1. 进入应用“应用能力 > 机器人 > 机器人自定义菜单”。
2. 选择**可切换菜单**。
3. 添加菜单项，菜单名称填写“新建会话”，响应动作选择**发送文字消息**。该界面无需另外填写发送内容。
4. 添加菜单项，菜单名称填写“切换会话”，响应动作选择**发送文字消息**。该界面无需另外填写发送内容。
5. 保存菜单后创建应用版本，提交管理员审核并发布。
6. 在目标飞书客户端验证菜单显示和发送结果。

该模式不占输入框上方空间。选择菜单项后，飞书直接把菜单名称“新建会话”或“切换会话”作为普通私聊文字发送，桥接在去掉首尾空白后精确映射为 `/new` 或 `/sessions`。私聊中手动发送 `/new` 或 `/sessions` 仍保持等效。只有整条文字等于这四个入口之一时才作为命令，包含这些词的自然语言句子仍交给 Copilot。该流程不依赖 `event_key`，也不要求本机直接处理菜单事件。

本版不承诺所有客户端版本都支持同一种菜单展示方式。应使用企业当前获准的飞书客户端，在发布后的真实设备上确认菜单位置和生效时间。

官方链接：

- [机器人菜单使用指南](https://open.feishu.cn/document/client-docs/bot-v3/bot-customized-menu?lang=zh-CN)
- [机器人自定义菜单事件](https://open.feishu.cn/document/client-docs/bot-v3/events/menu?lang=zh-CN)

## 7. 长连接、版本与发布顺序

飞书开发者后台只有在检测到本地长连接客户端在线时，才允许保存长连接订阅方式。推荐顺序如下：

1. 创建独立企业自建应用并开启机器人。
2. 申请 5 项应用身份 Scope。
3. 准备本机 `appId`、`appSecret` 和工作区配置。新装不填写 `allowedOpenIds`。按 [README](../README.md) 或 [离线安装与分发](offline-install.md) 安装并启动本地 Bridge。
4. 在开发者后台把事件订阅方式设为“使用长连接接收事件”并保存。若提示失败，先确认本地 Bridge 在线，不要改用 Webhook 或开放入站端口。
5. 添加 `im.message.receive_v1`。需要卡片按钮时，再添加 `card.action.trigger`。
6. 配置可切换菜单：菜单名称“新建会话”“切换会话”，响应动作选“发送文字消息”。
7. 将应用可用范围先限制为本人，创建应用版本并提交线上发布。
8. 等待企业管理员审核通过并完成发布。权限、事件、菜单和可用范围变更生效后，再由本人在机器人私聊发送第一条有效消息完成绑定。
9. 运行本机状态命令，确认长连接在线、无多实例且配置生效。

平台配置或客户端缓存可能有生效延迟，应发布后在目标客户端实测，不把“已保存”当作“已生效”。

## 8. 可用范围、审批与版本

应用可用范围与 API 权限是两套控制，不能用“加入可用范围”替代权限审批。

- 首次绑定前，可用范围应只包含应用所有者本人，避免其他人先发消息自动绑定。
- 扩大或调整可用范围需要按企业流程提交版本或由管理员处理，发布后生效。
- 基本信息、权限、事件、菜单或可用范围变化后，创建新版本，填写更新说明、能力变更、可用范围和申请理由，提交企业管理员审核。
- 管理员可配置免审或免审规则，不能默认企业一定免审。
- 版本号用于区分发布记录。本版产品版本是 `0.1.2`，企业发布版本号可按内部规范填写。

官方链接：

- [配置应用可用范围](https://open.feishu.cn/document/develop-process/test-and-release-app/availability?lang=zh-CN)
- [发布与审核自建应用](https://open.feishu.cn/document/best-practices/intro-to-custom-app-review?lang=zh-CN)

## 9. 日常操作与展示

### 9.1 普通消息与绑定

绑定完成后，本人在机器人私聊直接发送文字即可，不需要 `@` 或命令。只有当前绑定用户进入 Copilot 队列。飞书后台仍可能把平台事件投递给本机，但桥接会在下载资源和调用 Copilot 前完成身份与单聊校验。

### 9.2 `/new`

`/new` 由桥接直接处理。存在旧会话时，桥接在后台请求 Copilot 归纳旧会话并更新 config 同目录的用户记忆，最多保留 50 条，分为偏好、身份和习惯。身份类只记录用户主动说明的稳定角色、背景和身份，不从飞书资料或模型推断补充实际个人资料。桥接同时建立并预连接新会话，总结失败、超时或校验失败不会阻止新会话，也不会把总结发回飞书。

### 9.3 `/sessions`

`/sessions` 按需发送单张会话卡片。卡片只列出本次桥接进程内、当前绑定用户和当前工作区的会话，支持翻页、查看记录和继续指定会话。它不扫描本机其他历史、其他用户、其他工作区或其他进程记录。

- 存在活跃任务时，继续切换会被拒绝并提示稍后重试。
- 桥接重启后列表清空，旧卡片不能静默改接其他会话。
- 卡片所有权、聊天和进程状态不匹配时，操作会被拒绝。

### 9.4 文件

- 飞书入站附件保存到 `<workspace>/lark_file/msg-<随机>/<原文件名>`，此时不使用 Range，单文件必须小于 `100,000,000` 字节。
- 旧 `<workspace>/inbox/` 内容不迁移、不删除。
- 当前绑定用户在有效轮次中可以用自然语言要求回传多个本机常规文件。每个文件必须非空且不超过 `30,000,000` 字节。
- `/send` 不再是桥接文件命令，不会由桥接直接上传文件。请用自然语言说明目标文件，模型是否调用回传工具取决于当前任务和有效轮次授权。

### 9.5 用量尾注

每轮存在可靠、完整且可归因的 SDK 用量时，最终文本末尾自动追加一次 `本消息花费 <数值> credit`。缺少可靠用量、后台会话总结和其他用户消息不显示尾注。尾注不应包含 `open_id`、路径或原始 SDK 事件。

## 10. 排障

| 现象 | 优先检查 | 处理 |
| --- | --- | --- |
| 应用不可见或不能私聊 | 版本是否发布、可用范围是否包含本人、是否被禁用 | 按平台流程修复发布和范围，不要把同事加入白名单 |
| 长连接保存失败 | 本地 Bridge 是否在线、是否还有重复实例 | 先启动本地客户端并保持单实例，不改用 Webhook |
| 普通私聊正常，`/sessions` 卡片按钮无反应 | 是否订阅并发布 `card.action.trigger`、是否使用最新卡片 | 添加长连接卡片回传交互事件，创建版本并发布 |
| 旧悬浮菜单无反应 | 是否仍使用 `application.bot.menu_v6` 旧事件键 | 改为可切换菜单并选择“发送文字消息”响应动作，旧链路见 [旧菜单按钮链路诊断](button-diagnosis.md) |
| 新装第一条消息被非本人绑定 | 首次绑定前可用范围是否过宽 | 停止实例、清理绑定状态、收紧可用范围，再由本人发送首条有效私聊 |
| 消息被忽略且类别为 `unauthorized` | 发送者是否为当前绑定用户、是否为单聊 | 核对应用和绑定状态，不输出或分享完整 `open_id` |
| `/sessions` 为空或旧卡片失效 | Bridge 是否重启、是否切换过工作区或应用 | 重新发送 `/sessions`，旧卡片不跨进程恢复 |
| 入站附件未保存 | 是否达到或超过 `100,000,000` 字节、权限是否审批、文件名或流是否异常 | 入站不使用 Range，超限文件需由发送方拆分或改用其他受控传输 |
| 回传文件被拒绝 | 文件是否为空、超过 `30,000,000` 字节、不可读、目录、特殊文件或发送中变化 | 改为普通可读文件并控制大小，通过自然语言重试 |
| 没有 Credits 尾注 | SDK 是否返回完整可靠用量、是否为后台总结 | 缺失可靠数据时保持隐藏，不手工估算或补写 |
| 日志或状态异常 | 是否包含消息正文、完整身份、路径或原始响应 | 停止转述并保护现场，不复现已疑似秘密的值 |

排障先运行：

```bash
./scripts/status-mac.sh
```

只在本地查看脱敏状态。不要把 `config.json`、Copilot 配置、钥匙串内容、完整 `open_id`、消息正文或原始服务响应写入诊断记录。

## 11. 兼容、升级与止损

升级到 `0.1.2` 时检查以下变化：

- 新装配置省略 `allowedOpenIds`，由首条有效私聊自动绑定。旧单值配置继续使用本人固定身份。
- 飞书菜单改为可切换菜单：菜单名称“新建会话”“切换会话”，响应动作“发送文字消息”。旧 `application.bot.menu_v6` 推送事件配置不参与当前操作，故障按 [旧菜单按钮链路诊断](button-diagnosis.md) 处理。
- 普通消息继续只依赖 `im.message.receive_v1`。卡片操作增加 `card.action.trigger` 订阅要求。
- 新入站附件进入 `lark_file/msg-*`。旧 `inbox` 内容保持原位，不迁移。
- `/send` 用户命令取消，文件通过自然语言和当前轮次工具授权回传。
- 会话卡片只属于当前进程。重启后重新打开，旧卡片不作为跨进程入口。
- `prompt.md` 随安装副本分发，不依赖开发仓库绝对路径。本地 Agent 工具权限和配置发现保持高风险行为。

需要停止试点时，由管理员收紧应用可用范围或禁用成员，并停止本地 LaunchAgent。默认卸载保留配置、状态、日志和工作区：

```bash
./scripts/uninstall-mac.sh
```

经负责人确认后可使用 `./scripts/uninstall-mac.sh --purge` 清理桥接配置、绑定、运行状态和日志。任何卸载方式都不删除用户工作区文件。当前 `--purge` 也不删除 `config.json` 同目录的 `memory*.md`，需要清理用户记忆时应先确认归属并单独处理。若发现未授权访问、秘密泄漏、绕过托管审批或文件回传越权，应立即停用实例并按企业安全流程处理。

## 12. 官方参考

- [应用概述](https://open.feishu.cn/document/platform-overveiw/overview?lang=zh-CN)
- [机器人概述](https://open.feishu.cn/document/client-docs/bot-v3/bot-overview?lang=zh-CN)
- [机器人菜单使用指南](https://open.feishu.cn/document/client-docs/bot-v3/bot-customized-menu?lang=zh-CN)
- [申请 API 权限](https://open.feishu.cn/document/server-docs/application-scope/introduction?lang=zh-CN)
- [使用长连接接收事件](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case?lang=zh-CN)
- [步骤二：添加事件](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/subscription-event-case?lang=zh-CN)
- [配置应用可用范围](https://open.feishu.cn/document/develop-process/test-and-release-app/availability?lang=zh-CN)
- [发布与审核自建应用](https://open.feishu.cn/document/best-practices/intro-to-custom-app-review?lang=zh-CN)
