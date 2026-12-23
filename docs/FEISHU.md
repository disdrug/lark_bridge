# 飞书企业自建应用配置与灰度排障

本文面向 IT、试点负责人和员工应用所有者，说明 LarkBridge for Mac 所需的飞书侧配置。操作入口和限制会随飞书开放平台更新，发布前应以本文列出的官方页面为准。

> 权限口径：运行时只需 5 个应用身份 Scope；`application.bot.menu_v6` 的菜单事件不增加权限。`contact:user.id:readonly` 只是使用通讯录接口查 ID 时的可选权限，不属于运行权限。若实现改动，必须同步重新核对。

## 0. 0.1.0 最少还需准备什么

- IT：准备独立企业自建应用并开启机器人能力；按下方 JSON 申请 5 项应用身份权限。
- 事件：订阅 `im.message.receive_v1` 与 `application.bot.menu_v6`；长连接先让本地客户端在线，再保存订阅方式并添加事件。
- 菜单：在悬浮菜单中为“新建会话”配置推送事件 `new_session`，可按需为“帮助”配置推送事件 `help`；只在单聊展示，`/new` 与 `/send` 仍可用。
- 发布：创建应用版本并发布，完成管理员审核；发布成功后等待最多约 5 分钟再验菜单。
- 员工：用正式本地 Copilot CLI 完成持久登录，在同应用 API 调试台复制本人 `open_id`，只写入本机安全配置；凭据不入聊天、代码或工单。
- **设备与风险边界（本地定制版）**：当前分支按完整本机 Copilot agent 运行并自动批准绝大多数权限请求，飞书私聊等于是本机高权限入口。只应在受信任的专用测试 Mac/受限账户和获批数据范围内试点，并保护飞书账号和应用凭据；不要部署到存放敏感资料的主力机。

## 1. 先区分几个概念

### 1.1 企业自建应用、商店应用与 PersonalAgent

- 飞书官方《应用概述》公开定义的应用类型只有两种：**企业自建应用**和**商店应用**。企业自建应用由企业内部人员或企业授权开发者创建，通常只在本企业内发布和使用；商店应用由第三方服务商开发并上架，可供不同企业安装。
- 本项目使用**企业自建应用**，不创建商店应用。
- 官方另提供“一键创建飞书智能体应用”的 SDK 入口。该入口可让用户扫码后选择已有应用或新建应用，并按智能体清单预置机器人能力、权限和事件订阅。
- 仓库实现笔记中出现的 `archetype=PersonalAgent` 是注册流程参数。公开官方文档没有把“个人智能体”或 `PersonalAgent` 定义为第三种应用类型，也没有给出独立于开放平台应用之外的凭据主体。

因此：

1. 试点不依赖所谓“个人智能体自动变成企业机器人”的说法；
2. 不把一键创建入口的展示名称当作应用类型；
3. 不把一个应用取得的 `open_id`、`appId` 或 `appSecret` 用到另一个应用；
4. IT 应为每位试点员工分配独立的企业自建应用，或确认员工在正确的企业租户下独立创建。

官方链接：

- [应用概述](https://open.feishu.cn/document/platform-overveiw/overview?lang=zh-CN)
- [一键创建飞书智能体应用](https://open.feishu.cn/document/mcp_open_tools/integrating-agents-with-feishu/overview)

### 1.2 应用机器人与自定义机器人

飞书机器人分为应用机器人和自定义机器人：

| 类型 | 能力 | 是否适合本项目 |
| --- | --- | --- |
| 应用机器人 | 在开发者后台创建应用并开启机器人能力，可经授权调用开放接口和订阅事件 | 是 |
| 自定义机器人 | 通常添加在群设置中，以 Webhook 向群内推送消息，不能替代本项目所需的私聊事件与会话能力 | 否 |

本项目的“机器人”均指开启机器人能力的**企业自建应用机器人**。

官方链接：[机器人概述](https://open.feishu.cn/document/client-docs/bot-v3/bot-overview?lang=zh-CN)

## 2. 部署原则

### 2.1 一人一独立应用

- 每位试点员工必须有自己独立的 `appId` 和 `appSecret`。
- 不共享应用凭证，不在工单、群聊、截图、仓库、命令行参数或日志中传递 `appSecret`。
- 一位员工、一个独立应用，只绑定该应用下的本人唯一 `open_id`。
- 文档、聊天、代码和测试只写占位符。若真实 `appSecret` 或其他凭据曾暴露在聊天、代码或工单中，应立即在开发者后台重置 App Secret 或撤销相应授权，不得继续复用。

### 2.2 一台 Mac 一实例

长连接事件为集群模式，不向同一应用的多个客户端广播。同一应用建立多个客户端时，只有其中一个客户端会收到某条消息。

因此：

- 不要在两台 Mac 上同时运行同一应用；
- 不要用重装、调试进程或临时终端同时运行多个实例；
- 发现重复实例时先停止额外实例，不要通过修改事件订阅来掩盖竞争；
- 安装副本的重复启动应由用户级锁安全退出。

### 2.3 一个应用只服务一个本人

v0.1 的 `allowedOpenIds` 强制且仅允许一个值。不要为了“临时方便”把同事加入白名单，也不要让多人共用同一机器人私聊。多人场景需要重新设计身份路由和审批边界，不在当前 PRD 范围内。

## 3. 创建企业自建应用并开启机器人

1. 使用正确的企业租户登录[飞书开发者后台](https://open.feishu.cn/app)。
2. 创建**企业自建应用**，按企业规范填写应用名称、描述和图标。
3. 进入应用的“应用能力”区域，添加**机器人**能力。
4. 在应用的凭证与基础信息页面取得 `appId` 和 `appSecret`。
5. 只通过安全渠道把凭证写入本地配置。不要粘贴到智能体聊天、PRD、测试记录或 Git 文件。

正式试点前应确认应用归属企业、所有者、协作者和发布权限符合企业 IT 管理要求。

## 4. 在同一个应用下取得本人 `open_id`

### 4.1 为什么必须强调“同一个应用”

Open ID 是用户在某个应用内的身份标识。同一个飞书用户在不同应用中的 `open_id` 不同，统一以 `ou_` 开头。

所以，以下值都不是本项目的合法白名单：

- 其他飞书应用下取得的 `ou_...`；
- 一键创建智能体时另一个应用生成的 `ou_...`；
- 昵称、邮箱、手机号、User ID、Union ID；
- 模型输出或手工猜测的标识。

必须在本项目最终使用的**同一个企业自建应用**下，取得本人的 `open_id`，并只把该值写入 `allowedOpenIds`。

### 4.2 方式一：API 调试台快速复制

这是不额外申请通讯录权限的最短路径。由员工本人登录[API 调试台](https://open.feishu.cn/api-explorer)，IT 仅在员工看不到应用时授予必要的应用协作访问：

1. 在调试台顶部确认当前选中的就是本项目最终使用的**同一个企业自建应用**，核对应用名称、租户和已知 `appId`，不要停留在个人智能体或其他应用。
2. 找到[发送消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create)接口，在“查询参数”中把 `receive_id_type` 设为 `open_id`。
3. 点击“快速复制 open_id”，在成员选择中按本人准确姓名、手机号或邮箱找到本人，点击“复制成员 ID”。
4. 确认复制值为 `ou_...`，只写入本机规范配置的 `allowedOpenIds`；不要发到聊天、工单或仓库。

不要把其他应用、Aily 或 `PersonalAgent` 入口中的 `open_id` 复制过来；同名人员或其他账号也必须重新核对。通过该调试台方式取得 `open_id` 不需要额外申请 `contact:user.id:readonly`。

### 4.3 方式二：调用接口获取

可使用官方“通过手机号或邮箱获取用户 ID”接口：

1. 为本项目应用开通 `contact:user.id:readonly` 权限；
2. 使用该应用的 `tenant_access_token`；
3. 将查询参数 `user_id_type` 设置为 `open_id`；
4. 传入本人已由企业允许使用的邮箱或手机号；
5. 将响应中的 `user_id` 值作为 `open_id`，确认其以 `ou_` 开头；
6. 仅把本人这一个值写入 `allowedOpenIds`。

只有在接受该权限和相应数据管控时才使用此方式。若通过调试台手动复制即可完成，不应为了取 ID 额外保留不必要的长期权限。

官方链接：

- [如何获取用户的 Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid?lang=zh-CN)
- [如何获取不同的用户 ID](https://open.feishu.cn/document/platform-overveiw/basic-concepts/user-identity-introduction/open-id?lang=zh-CN)
- [通过手机号或邮箱获取用户 ID](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/contact-v3/user/batch_get_id)

## 5. 权限与事件配置

### 5.1 总体规则

- API 权限以应用为维度授予，每个应用独立申请，不能由一个应用授权给另一个应用。
- 按最小权限原则，只申请本桥接实际使用的接口和事件所需权限。
- 涉及敏感数据的权限通常需要创建版本并提交企业管理员审核；管理员配置免审或免审规则的，以企业实际策略为准。
- 添加事件时，开发者后台可提供“确认开通权限”入口。不要因为页面提供批量开通，就默认全选智能体示例清单中的所有权限。
- 即使权限已经审批或免审，事件订阅配置变更后通常仍需发布应用版本才能生效。

官方链接：

- [申请 API 权限](https://open.feishu.cn/document/server-docs/application-scope/introduction?lang=zh-CN)
- [步骤二：添加事件](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/subscription-event-case?lang=zh-CN)

### 5.2 本项目实际需要的权限范围

#### 运行时最小权限集合

| 能力 | 当前实际调用 | 需要申请的 Scope | 选择说明 |
| --- | --- | --- | --- |
| 接收本人私聊事件 | 长连接只注册事件 `im.message.receive_v1` | `im:message.p2p_msg:readonly` | “读取用户发给机器人的单聊消息”，不申请群聊权限 |
| 发送文本、交互卡片或文件消息 | `im.v1.message.create`，按 `chat_id` 发送 | `im:message:send_as_bot` | “以应用的身份发消息”，不选更宽的 `im:message` 或历史 `im:message:send` |
| 下载入站图片/文件 | `im.v1.messageResource.get` | `im:message:readonly` | 官方端点只接受 `im:message`、`im:message:readonly` 或历史/离线 `im:message.history:readonly`；新应用选择较窄的现行只读项 |
| 模型通过 `send_file_to_chat` 回传交付物，或本人用 `/send` 回传文件 | `im.v1.file.create` | `im:resource` | “获取与上传图片或文件资源”，不选标记为历史/离线的 `im:resource:upload` |
| 流式卡片创建、内容更新和结束流式更新 | `cardkit.v1.card.create`、`cardkit.v1.cardElement.content`、`cardkit.v1.card.settings` | `cardkit:card:write` | 当前实现三个 CardKit 写接口共用这一个权限，不需要卡片读取权限 |

#### 一次性批量导入

在开发者后台进入目标应用的 **开发配置 > 权限管理**，点击 **批量导入/导出权限**，粘贴以下 JSON；确认新增清单后申请开通。它只含 5 个应用身份 Scope，不含 `user` 权限或任何身份值：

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

批量导入只新增权限，不会移除应用已有的多余权限。若应用前期已经多选权限，应在“权限管理”中另行审计并移除。若后续选择用通讯录 `batch_get_id` 接口查 ID，再单独评估是否申请 `contact:user.id:readonly`；不要把它加入本 JSON。权限开通后仍需按第 7 节创建版本并发布，需审核的权限以管理员通过为准。

对应官方接口文档：

- [接收消息事件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive)
- [发送消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create)
- [获取消息中的资源文件](https://open.feishu.cn/document/server-docs/im-v1/message/get-2?lang=zh-CN)
- [上传文件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/file/create)
- [创建卡片实体](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/cardkit-v1/card/create)
- [流式更新文本](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/cardkit-v1/card-element/content)
- [更新卡片实体配置](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/cardkit-v1/card/settings)
- [申请 API 权限与批量导入说明](https://open.feishu.cn/document/server-docs/application-scope/introduction?lang=zh-CN)

> 管理员评估点：`im:message.p2p_msg:readonly` 只解决单聊事件订阅，`im:resource` 只覆盖文件上传，两者都不在 `messageResource.get` 的可接受权限列表中。该下载端点当前可用的最窄现行权限仍是 `im:message:readonly`，但其官方描述为“获取单聊、群组消息”，读取面比本项目“仅本人单聊”更宽。管理员应在审批时明确评估这项只读权限；若不接受，应停用入站附件下载或重新设计，不能用不满足接口要求的 Scope 代替。

#### 仅首次配置时可选

| 场景 | Scope | 说明 |
| --- | --- | --- |
| 通过通讯录接口按邮箱或手机号取得本人 `open_id` | `contact:user.id:readonly` | 仅采用 `batch_get_id` 方式时需要。若通过调试台在同一个应用下手动获取，不要为了本桥接额外保留此权限；桥接运行时不调用通讯录接口 |

#### 明确不需要的权限

- 不申请 `im:message:update`。流式更新走 CardKit，未调用“更新消息”接口；降级答复只做新的普通文本发送。
- 不申请 `cardkit:card:read`。当前代码只创建和写入卡片，不读取卡片实体。
- 不申请任何群聊消息读取或群管理权限。代码虽注册同一个 `im.message.receive_v1` 事件，但只运行授权的本人单聊；最小事件权限选择 `im:message.p2p_msg:readonly`。
- 不申请 `contact:user.employee_id:readonly`。桥接不请求或使用发送者的 User ID。
- 不因“一键创建智能体应用”的示例清单而批量全选。该清单覆盖面大于本项目实际功能，应以本节的实际调用为准。

> 事件订阅使用正确的事件名还不够，应用必须具备上述事件和接口权限，并完成版本发布。测试联调阶段的免审路径不能替代正式版本配置。若以后移除 CardKit 流式实现，应重新评估并删除不再使用的 `cardkit:card:write`。

### 5.3 私聊悬浮菜单：“新建会话”和“帮助”

当前桥接接受两个机器人自定义菜单事件键。`new_session` 执行与 `/new` 相同的新会话逻辑；`help` 返回固定的消息、附件和文件回传说明，不调用 Copilot。机器人自定义菜单仅支持单聊、不支持群聊；悬浮菜单要求飞书客户端 `7.22+`。

使用“发送文字消息”会把菜单文案本身发出，无法同时做到按钮显示“新建会话”而发送 `/new`。因此两个菜单都采用“推送事件”：

1. 在“事件与回调/事件配置”中使用支持的订阅方式添加 `application.bot.menu_v6`（机器人自定义菜单事件）。当前长连接方式先确认本机客户端在线并保存订阅方式，再添加事件。
2. 在机器人能力页面开启“机器人自定义菜单”，选择**悬浮菜单**。添加主菜单“新建会话”，动作选择“推送事件”，`event_key` 准确填写 `new_session`；如需帮助入口，再添加“帮助”，动作同为“推送事件”，`event_key` 准确填写 `help`。
3. 保存菜单后创建应用版本并发布，完成管理员审核；发布成功后等待最多约 5 分钟再在目标手机客户端验证。
4. 桥接收到事件后校验 `event_key` 属于 `new_session` 或 `help`，并校验 `operator.operator_id.open_id == allowedOpenIds[0]`。`new_session` 执行与 `/new` 相同的新会话逻辑，`help` 返回帮助文本。事件没有 `chat_id`/`message_id`，反馈消息使用 `operator.operator_id.open_id` 定位单聊。其他键会按 `unsupported_key` 忽略。

权限补充：订阅 `application.bot.menu_v6` 的官方权限要求为“无”，`operator.operator_id.open_id` 和 `event_key` 不需要字段权限；不要额外申请 `application:application.bot.operator_name:readonly` 或 `contact:user.employee_id:readonly`。若需发送确认消息，继续使用已有的 `im:message:send_as_bot`。`/new` 与 `/send` 文字命令仍保留可用。

官方链接：

- [机器人菜单使用指南](https://open.feishu.cn/document/client-docs/bot-v3/bot-customized-menu?lang=zh-CN)
- [机器人自定义菜单事件](https://open.feishu.cn/document/client-docs/bot-v3/events/menu?lang=zh-CN)

## 6. 长连接与事件配置顺序

### 6.1 为什么顺序不能反

飞书开发者后台只有在检测到本地长连接客户端在线时，才允许把订阅方式保存为“使用长连接接收事件”。因此不能先在后台勾选长连接，再指望本机服务据此建立连接。

### 6.2 正确顺序

1. 在正确企业租户下创建独立企业自建应用并开启机器人能力。
2. 安全准备 `appId`、同一应用下的本人 `open_id`、`appSecret` 和工作区设置。`workspaceEnabled` 省略或为 `true` 时填写专用 `workspace`；显式为 `false` 时省略 `workspace`，由桥接使用应用数据目录下的私有默认目录。规范化后的 `workspace` 本身即文件工具根、`inbox` 位置和 `/send` 相对根，不再要求其下 `lark_file` 子目录；提示词约定新交付物默认放在其下 `lark_file/`。
3. 按 `README.md` 在当前用户的 Mac 上启动本地长连接客户端。若平台侧尚未完成订阅方式保存，状态可先显示待配置，但本地客户端必须能保持在线。
4. 进入该应用的“事件与回调”或“事件配置”页面，把订阅方式编辑为“使用长连接接收事件”并保存。若提示失败，先确认本地客户端在线，不要切换到 Webhook 或开放入站端口。
5. 添加本项目需要的事件，至少核对应用身份订阅的 `im.message.receive_v1`，并开通与之匹配的权限。
6. 创建应用版本，检查权限变更、事件配置和可用范围，提交线上发布。
7. 等待企业管理员审核通过。审核通过并发布后，权限、事件订阅和可用范围变更才正式生效。
8. 在 Mac 上运行状态命令，确认长连接在线、无多实例且当前版本配置已生效。

### 6.3 运行时约束

官方文档明确说明：

- 长连接仅支持企业自建应用；
- 每个应用最多建立 50 个连接；
- 多个客户端同时在线时，同一事件只随机投递给其中一个客户端；
- 客户端收到消息后应在 3 秒内处理完成且不抛异常，否则会触发超时重推。

对本项目的含义是：

- 不要多实例并行争抢同一应用消息；
- 桥接必须先完成鉴权与持久幂等处理，尽快确认可接受的事件，不能把长时间 Copilot 执行阻塞在事件确认路径上；
- 重推不能导致重复调用 Copilot 或重复产生副作用；
- 3 秒约束、重推行为和去重恢复必须在自动化与真机测试中验证。

官方链接：[使用长连接接收事件](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case?lang=zh-CN)

## 7. 可用范围、发布与管理员审批

### 7.1 配置可用范围

开发者创建版本时，在版本详情的“可用范围”中选择仅试点员工、试点部门或全部成员。正式大规模推广前应遵循最小可用原则。

规则：

- 开发者每次修改可用范围后，需要提交版本审核；管理员审核通过并发布后新范围才生效；
- 企业管理员可在管理后台直接调整指定应用的可用范围和禁用成员，无需沿开发者的版本修改流程；
- 可用成员与禁用成员同时配置时，禁用成员优先，但应用所有者仍可使用；
- 可用范围不等于 API 权限，不能用“把用户加入可用范围”替代事件或接口权限审核。

官方链接：[配置应用可用范围](https://open.feishu.cn/document/develop-process/test-and-release-app/availability?lang=zh-CN)

### 7.2 发布与审核

应用的基本信息、权限范围、应用功能、事件订阅或可用范围变化时，应创建新版本：

1. 在开发者后台进入“应用发布”或“版本管理与发布”；
2. 创建版本，设置版本号、更新说明、能力与权限变更、可用范围及申请理由；
3. 保存后选择“申请线上发布”；
4. 企业管理员在管理后台“应用审核”或飞书审批中审核；
5. 审核通过后应用自动发布，相关配置生效。

管理员可为具体应用开启免审，或配置免审策略。试点负责人不能假定本企业一定免审，应在排期时预留审核时间。

官方链接：[发布与审核自建应用](https://open.feishu.cn/document/best-practices/intro-to-custom-app-review?lang=zh-CN)

## 8. 单机试点灰度流程

本 PRD 的灰度采用“飞书可用范围控制 + 单台 Mac 试点”，不建设额外云端灰度服务。

### 8.1 阶段 A：准备企业自建应用

1. 为试点员工创建独立企业自建应用并开启机器人能力。
2. 在该应用下取得试点员工本人的唯一 `open_id`。
3. 按最终权限依据完成权限和事件配置。
4. 按第 6 节顺序启动本机长连接、保存订阅方式并添加事件。
5. 创建版本时把可用范围收敛到试点员工；如企业要求审批，提交管理员审核。

阶段出口：应用已发布、长连接保存成功、权限与事件生效、本人 `open_id` 确实属于同一应用。

### 8.2 阶段 B：单台 Mac 验证

1. 由员工确认正式 GitHub Copilot CLI 支持协议 4（`1.0.128` 已核对），并用该本地 CLI 完成本机持久登录；桥接运行时不进入旧 SDK 路径。
2. 以用户级方式在受信任的专用 Mac/受限账户上安装 LarkBridge，确认没有 `sudo`、没有系统级守护进程、没有入站端口；已接受完整本机 agent 与自动批准非托管权限请求的风险。
3. 运行 `./scripts/status-mac.sh`，确认单实例、配置合法、Copilot 前提满足、长连接在线。
4. 员工用本人飞书账号打开与机器人的私聊，直接发送文字即可交给 Copilot，不需要 `@` 或命令；再验证 `/new`、“新建会话”/“帮助”菜单、带说明附件和单独发送附件。附件保存到 `<workspace>/inbox/msg-<随机>/`；单发附件会收到“已收到文件”，后续可自然语言索要文件，模型也可在每轮回传授权下主动交付产物。系统不再发送带固定 `/send` 路径的回执，旧的“回传此文件请发送”说明已过时。
5. 验证完整 agent 行为：普通 shell/读写/联网/MCP 等非托管权限请求按定制策略自动批准，`managedApprovalRequired` 返回 `user-not-available`；确认目标准则允许该行为并检查日志只包含脱敏类别，没有 `appSecret`、令牌、消息正文或完整 `open_id`。

阶段出口：核心功能、安全拒绝、单实例和隐私检查全部通过；任一项阻断问题未关闭时不得扩容。

### 8.3 阶段 C：扩大可用范围

1. 试点负责人根据验收记录决定是否扩大到下一批员工。
2. 为新增员工分别创建独立应用，不得复制第一名员工的 `appId`、`appSecret` 或 `open_id`。
3. 对同一应用扩大公开用户范围时，开发者创建新版本并重新提交审核；管理员直接在管理后台调整范围时，应同步更新运维记录。
4. 每批扩容继续观察长连接稳定性、重连、队列、交付不确定计数和日志合规性。

## 9. 排障清单

| 现象 | 优先检查 | 处理 |
| --- | --- | --- |
| 后台无法保存“使用长连接接收事件” | 本地客户端是否真正在线；是否选错应用或租户 | 先启动并确认客户端在线，再保存；不要改为无鉴权 Webhook 或开放端口 |
| 状态显示长连接离线、频繁重连 | 当前用户桌面会话、网络、时间和代理；是否有多个客户端 | 恢复网络与桌面会话，排除重复客户端；只保留单实例并查看脱敏重连计数 |
| 私聊没有任何回复 | 应用是否已发布；管理员是否已审核；事件是否添加；员工是否在可用范围；本地实例是否在线 | 按发布、权限、事件、可用范围、在线状态顺序排查 |
| 应用在飞书里不可见或无法发起私聊 | 版本是否通过、可用范围是否包含该员工、是否被管理员禁用 | 由开发者或管理员按平台流程调整；不要把同事加入 `allowedOpenIds` |
| `unauthorized` 且 `stage=open_id_mismatch` | 在 API 调试台选中的应用是否与本机 `appId` 完全相同，成员是否为手机登录账号 | 按第 4 节重新复制该应用下本人的 Open ID，更新 `allowedOpenIds` 后重启桥接，不要把 ID 发到聊天中 |
| `unauthorized` 且 `stage=not_user` 或 `not_private_chat` | 发送者不是用户，或者消息不在单聊中 | 用本人账号打开与应用机器人的单聊，直接发送 `/new` |
| `unauthorized` 且 `stage=open_id_missing` 或 `operator_id_invalid` | 消息缺少发送者 Open ID，或菜单事件缺少有效的操作人身份 | 核实事件类型、应用和 SDK 版本，勿改用 User ID 或跳过白名单 |
| `menu_event_ignored` 且 `reason=unsupported_key` | 菜单点击已送达，但事件键不匹配 | 核实已发布版本中动作是“推送事件”，事件键精确为 `new_session` 或 `help`，不含引号或多余空格；修改后重新发布 |
| 菜单日志出现 `menu_event_malformed` 且 `reason=payload_invalid` / `event_key_missing` / `operator_missing` | 菜单事件信封缺少可解析事件、`event_key` 或 `operator`；只记录固定原因码，不含 payload | 核对事件订阅是否为 `application.bot.menu_v6`、菜单动作是否为推送事件及已发布版本；不要把事件内容或身份标识写入诊断记录 |
| 两台 Mac 交替收到消息或状态异常 | 是否把同一应用配置到多台 Mac；是否残留调试客户端 | 立即停止额外实例；保持一应用一机一实例 |
| 回复发送失败 | 最终权限是否审批并发布；是否超过平台配额或限制；是否是卡片/消息接口问题 | 按状态中的脱敏错误类别排查；流式失败时应走最终答复降级，不把未知发送结果盲目重发 |
| 入站附件未保存 | 应用是否具备资源下载权限；文件是否超过双向单文件 `20 MiB`；文件名、断流或磁盘状态 | 该消息安全失败并清理临时产物；附件目录应为 `<workspace>/inbox/msg-<随机>/`，不要解析 URL 或放宽路径校验 |
| 回传文件被拒绝 | 模型是否调用 `send_file_to_chat` 且本轮授权未消费；路径是否相对 `<workspace>` 根、文件是否存在、是否为目录、符号链接、硬链接、受保护文件或超过 `20 MiB` | 用 `/send` 指定相对 `<workspace>` 根（`workspace` 本身即文件根）的普通文件路径；路径不存在返回 `not_found` 且保留本轮授权可重试；新产物按提示词约定通常在 `lark_file/` 下 |
| 卡片不更新但最终答复到达 | 卡片权限、平台限频或更新接口状态 | 视为预期降级路径核验最终答复；若最终答复也失败，报告“仅部分送达”或“交付不确定” |
| 日志或状态异常 | 是否输出了配置值、消息、完整标识或原始响应 | 立即停止扩散，按安全问题处理；不得把疑似秘密粘贴到工单 |

排障时优先运行：

```bash
./scripts/status-mac.sh
```

只在本地查看脱敏状态。不要把完整 `config.json`、Copilot 配置、钥匙串内容或原始服务响应加入诊断记录。

## 10. 回退与止损

1. 发现秘密泄漏、非本人/群聊越权访问、未经发起轮次授权的文件外发、超过 `20 MiB` 仍被发送、绕过 `managedApprovalRequired` 或多实例竞争消息时，立即停止试点实例。注意：本地定制版对非托管 shell、读写、联网、MCP 等请求自动批准是预期行为，不是止损触发条件；若无法接受该风险应改用上游受限版本。
2. 员工侧可执行默认卸载，移除 LaunchAgent 和安装副本，但保留 `config.json`、`state`、`runtime`、日志和用户工作区：

   ```bash
   ./scripts/uninstall-mac.sh
   ```

3. 需要清理桥接拥有的配置、运行状态和日志时，经负责人批准后执行 `./scripts/uninstall-mac.sh --purge`。该操作额外删除 `config.json`、`state`、`runtime` 和 `~/Library/Logs/LarkBridgeMac`，仍绝不删除用户工作区。
4. 平台侧由管理员在管理后台收紧可用范围，或由开发者创建更严格的新版本重新审核。不要通过共享凭证、开放入站端口或放宽本地校验止损。
5. 保留不含秘密的时间和错误类别用于复盘，不上传消息正文或凭据。

## 11. 官方参考汇总

- [应用概述](https://open.feishu.cn/document/platform-overveiw/overview?lang=zh-CN)
- [机器人概述](https://open.feishu.cn/document/client-docs/bot-v3/bot-overview?lang=zh-CN)
- [一键创建飞书智能体应用](https://open.feishu.cn/document/mcp_open_tools/integrating-agents-with-feishu/overview)
- [如何获取用户的 Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid?lang=zh-CN)
- [申请 API 权限](https://open.feishu.cn/document/server-docs/application-scope/introduction?lang=zh-CN)
- [发送消息 API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create)
- [获取消息中的资源文件 API](https://open.feishu.cn/document/server-docs/im-v1/message/get-2?lang=zh-CN)
- [上传文件 API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/file/create)
- [接收消息事件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive)
- [创建卡片实体 API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/cardkit-v1/card/create)
- [流式更新文本 API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/cardkit-v1/card-element/content)
- [更新卡片实体配置 API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/cardkit-v1/card/settings)
- [使用长连接接收事件](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case?lang=zh-CN)
- [步骤二：添加事件](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/subscription-event-case?lang=zh-CN)
- [配置应用可用范围](https://open.feishu.cn/document/develop-process/test-and-release-app/availability?lang=zh-CN)
- [发布与审核自建应用](https://open.feishu.cn/document/best-practices/intro-to-custom-app-review?lang=zh-CN)
