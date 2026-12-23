# `lark-bridge` 旧自定义菜单按钮链路诊断

- 分析基线：`origin/main@ee2dc613f1f5a752ca4493238a2ba2e3b185532a`（2026-12-23）
- 适用现象：两台电脑各运行一份桥接，分别使用不同的飞书企业自建应用。正常私聊和 `/new` 均可用，两个机器人自定义菜单点击后无反馈。
- 范围：只诊断旧的自定义菜单事件链路 `application.bot.menu_v6`。当前基线没有卡片按钮，也没有注册 `card.action.trigger`，消息卡片回传交互不在本次链路内。
- 证据标记：`已证实` 表示可由基线源码、仓库测试或飞书官方文档直接确认。`待核实` 表示必须采集故障机现场数据后才能下结论。

## 1. 结论摘要

1. `已证实`：正常私聊和 `/new` 成功，已经证明该应用当前的飞书凭证、长连接、`im.message.receive_v1` 订阅、机器人能力、单聊权限、`chat_id` 发送路径、配置的单人 `open_id` 和 Copilot reset 基本可用。它没有证明该应用已订阅并发布 `application.bot.menu_v6`。
2. `已证实`：当前基线 `ee2dc61` 注册了 `im.message.receive_v1` 和 `application.bot.menu_v6`。引入菜单之前的旧桥接版本只注册 `im.message.receive_v1`。两次构建的 `package.json` 版本都为 `0.1.0`，故障机必须检查安装副本是否包含菜单处理器，不能只看版本号。
3. `已证实`：SDK `1.78.0` 对标准 v2 菜单信封会合并 `header` 和 `event` 后调用处理器。仓库使用真实 SDK `WSClient` 的回环测试验证了 `event_id`、`event_type`、`app_id`、`event_key` 和 `operator`。当前基线没有证据表明标准菜单信封会稳定变形。
4. `已证实`：`/new` 使用 `receive_id_type=chat_id` 回复，自定义菜单使用 `receive_id_type=open_id` 回复配置中的本人 `allowedOpenIds[0]`。两者最终都调用 `im.v1.message.create`，菜单链路多了一个独立失败点，即 `sendTextToOpenId`。
5. `已证实`：仓库没有检查“应用可用范围、已发布版本、权限是否审批、客户端版本”的准入代码。平台负责这些准入，桥接本地只校验配置应用凭证、唯一本人 `open_id`、单聊身份和菜单事件键。
6. 当前最优先排查项是应用 B 是否把 `application.bot.menu_v6` 加入事件订阅并完成发布、故障机安装副本是否包含菜单处理器、两个菜单是否配置为“推送事件”并填写精确事件键。`open_id` 不符已有反证，因为同一配置下的正常私聊和 `/new` 已通过，不应列为首要原因。

## 2. 基线代码证据

| 环节 | 基线位置 | 已证实行为 |
| --- | --- | --- |
| 事件注册 | `src/feishu.js:1334-1365` | 注册 `im.message.receive_v1` 与 `application.bot.menu_v6`。未注册 `card.action.trigger`。 |
| 长连接 | `src/feishu.js:1370-1385` | 用配置的 `appId`、`appSecret` 创建官方 SDK `WSClient`，开启自动重连。 |
| 菜单信封整理 | `src/feishu.js:372-385` | 兼容 SDK 已展平对象和嵌套 `header`/`event` 对象。 |
| 菜单入站诊断 | `src/feishu.js:1348-1363` | 处理器被调用后立即记录 `menu_event_received`，字段不完整时记录固定原因码。 |
| 菜单准入 | `src/bridge-events.js:44-61` | 校验 `event_key`、`event_id`、`operator.operator_id.open_id`，且必须等于唯一配置本人。 |
| 消息准入 | `src/bridge-events.js:13-41` | 校验用户、单聊和发送者 `open_id`。正常私聊通过即证明这些条件已满足。 |
| `/new` 回复 | `src/bridge.js:707-721`、`src/bridge.js:564-589` | 以消息事件中的 `chat_id` 回复。 |
| 菜单回复 | `src/bridge.js:575-599`、`src/bridge.js:909-950` | `new_session` 调用同一 reset，`help` 发送固定文案，目标均为配置本人的 `open_id`。 |
| 发送 API | `src/feishu.js:505-525`、`src/feishu.js:642-653` | `chat_id` 与 `open_id` 均调用 `im.v1.message.create`，仅 `receive_id_type` 不同。 |
| 日志失败分类 | `src/bridge.js:260-280`、`src/bridge.js:972-1009` | `open_id` 发送异常记录 `text_delivery_failed`，任务失败类别进入运行状态。 |
| 后台日志过滤 | `src/index.js:4-29` | 只保留固定事件名及 `reason`、`stage`、`queueLength`、`signal` 等安全字段。 |

菜单功能历史也已确认。`a1ae926` 引入私聊菜单。其父提交 `a1ae926^` 的 `src/feishu.js` 只注册 `im.message.receive_v1`。`a1ae926` 之前、之时和当前基线的包版本都为 `0.1.0`，且 SDK 依赖均为 `1.78.0`。

## 3. 是否存在应用自身准入层

存在两层不同性质的准入。

### 3.1 飞书平台准入

`已证实`：飞书平台负责以下应用级配置。

- 应用可用范围决定哪些成员可以使用应用。发送消息官方文档明确要求，给用户发送消息时，用户必须在机器人可用范围内。
- 基本信息、权限范围、应用能力和事件订阅发生变更后，需要创建应用版本、完成管理员审核并发布才生效。测试版可能有独立行为，不应把测试态结论直接套到正式发布态。
- 机器人能力、私聊接收权限和发送权限由平台按应用和已发布版本执行。
- 机器人自定义菜单的展示、动作、事件键和客户端最低版本由平台控制。
- `已证实`：长连接认证把连接绑定到该应用的 `appId` 和 `appSecret`，同一应用多客户端为集群投递。当前两台电脑使用不同应用时，这一竞争条件不成立。故障机仍应用 `appId` 指纹确认两台确实不同。

### 3.2 桥接本地准入

`已证实`：桥接只做以下窄准入。

- 配置强制只有 1 个 `appId`、1 个 `appSecret` 和 1 个 `allowedOpenIds` 值，见 `src/config.js:171-221`。
- 长连接由配置应用凭证建立。
- 普通消息必须是 `sender_type=user`、`chat_type=p2p`、发送者 `open_id` 精确等于配置本人。
- 菜单必须是 `new_session` 或 `help`，有合法 `event_id`，且 `operator.operator_id.open_id` 精确等于配置本人。
- 仓库没有查询或校验应用可用范围、已发布版本、管理员审核状态、客户端版本、应用是否启用机器人或权限审批状态。
- `classifyMenu` 没有单独核对事件头中的 `app_id` 或 `tenant_key`。桥接信任经过应用凭证鉴权的长连接通道，再用应用级 `open_id` 绑定本人。

因此，仓库存在“单应用凭证 + 唯一本人 + 固定菜单键”的本地准入层。它没有通用的应用可用范围或发版准入层。实际可用条件是飞书平台准入与桥接本地准入同时成立。

## 4. 复制配置到另一个应用会带来什么

`已证实`：`open_id` 是用户在某个应用内的身份，同一个用户在两个应用中的 `open_id` 不同。复制桥接配置不会复制飞书控制台中的应用定义。

| 复制方式 | 结果 | 当前现场判断 |
| --- | --- | --- |
| 整份配置复制后没有更换 `appId`、`appSecret` | 两台桥接实际上仍是同一应用，会在长连接集群内随机分流。 | 用 `appId` 指纹核对。若两台指纹相同，则此前的“不同应用”前提不成立。 |
| 更换了 `appId`、`appSecret`，保留旧应用的 `allowedOpenIds` | 新应用事件中的 `open_id` 与旧值不同，普通私聊会被日志记为 `event_ignored`、`unauthorized`、`open_id_mismatch`。 | 当前现场普通私聊和 `/new` 正常，已有反证。该问题可以排除为当前整条消息链路的首要原因。 |
| 更换成新应用凭证并重新取得新应用 `open_id` | 桥接能通过本地身份校验，但新应用仍需单独配置机器人能力、权限、事件订阅、菜单和可用范围。 | 最符合当前现场。普通消息通过不能把应用 A 的事件、菜单或版本设置带到应用 B。 |
| 只复制配置中的工作区和 Copilot 参数 | 不影响飞书准入，也不会引入原应用的事件订阅。 | 与本次菜单无反应无直接关系。 |

保留配置中的旧 `open_id` 还会影响菜单身份检查。菜单身份不符会在 `menu_event_received` 后留下 `menu_event_ignored` 和 `unauthorized`。它需要日志证据，当前不应先于事件发布和桥接构建版本排查。

## 5. `/new` 与两个菜单的路径差异

| 入口 | 入站事件 | 身份证据 | 回复目标 | 最终 API | 失败可见日志 |
| --- | --- | --- | --- | --- | --- |
| 普通私聊 | `im.message.receive_v1` | `sender.sender_id.open_id`、`chat_type=p2p` | 消息内 `chat_id` | `message.create`，`receive_id_type=chat_id` | `event_ignored`、`text_delivery_failed`、`reply_*_failed` |
| `/new` | `im.message.receive_v1` | 同上 | 消息内 `chat_id` | 同上，再调用 `copilot.reset()` | 同上，另有 `copilot_reset_failed` |
| “新建会话”菜单 | `application.bot.menu_v6` | `operator.operator_id.open_id`、`event_key=new_session`、`event_id` | 配置本人 `allowedOpenIds[0]` | `message.create`，`receive_id_type=open_id` | `menu_event_received`、`menu_event_malformed`、`menu_event_ignored`、`text_delivery_failed`，状态类别可为 `reset_reply_failed` |
| “帮助”菜单 | `application.bot.menu_v6` | `operator.operator_id.open_id`、`event_key=help`、`event_id` | 配置本人 `allowedOpenIds[0]` | `message.create`，`receive_id_type=open_id` | 同上，状态类别可为 `menu_reply_failed` |

`/new` 完全正常能证明什么。

- 当前应用的长连接成功接收过 `im.message.receive_v1`。
- 本机配置的应用凭证、唯一 `open_id` 和该应用契约一致。
- 该应用已发布版本包含消息接收和机器人回复所需能力。
- 同一 `im.v1.message.create` 接口与 `im:message:send_as_bot` 权限在 `chat_id` 模式下可用。
- `copilot.reset()` 在本机可用。

`/new` 完全正常不能证明什么。

- 不能证明应用已添加 `application.bot.menu_v6`，正常消息订阅存在不代表菜单事件订阅存在。
- 不能证明故障机桥接构建注册了菜单处理器。
- 不能证明两个菜单的动作是“推送事件”，也不能证明 `event_key` 正确或新版本已发布到客户端。
- 不能证明 `receive_id_type=open_id` 的发送请求一定成功。它只在菜单事件真正进入任务队列后才会被调用。
- 不能证明当前长连接此刻仍在线。`status.json` 的 `connected=true` 在 `src/index.js:197-199` 启动后写入一次，后续 SDK 自动重连没有回调到状态仓库。它是启动态记录，不是实时心跳。

## 6. SDK 事件变形核查

### 6.1 官方菜单事件形状

`已证实`：官方“机器人自定义菜单事件”为 `application.bot.menu_v6`，仅自建应用，权限要求为无。标准 v2 信封包含以下关键层级。

- `header.event_type=application.bot.menu_v6`
- `header.event_id`
- `header.app_id`
- `event.event_key`
- `event.operator.operator_id.open_id`

旧文档里的 webhook 示例也显示业务代码从 `body.event.event_key` 与 `body.event.operator.operator_id.open_id` 取值。长连接模式下仍由 SDK 分发同一个事件类型。

### 6.2 SDK 1.78.0 的实际处理

`已证实`：查看安装的 `@larksuiteoapi/node-sdk@1.78.0` 可确认以下流程。

1. `RequestHandle.parse` 遇到 `schema` 时，把 `header` 和 `event` 合并为单个对象，并额外从 `header.event_type` 提取事件类型。
2. `EventDispatcher.invokeWithHandle` 按 `targetData.event_type` 精确查找已注册处理器。
3. 没有对应处理器时，SDK 发出 `no <event_type> handle` 警告。
4. `WSClient` 在确认事件分发完成后回写响应。事件处理器应尽快返回，实际任务可在上层异步入队。

当前桥接把 SDK logger 指向全静默对象，并把级别设为 `fatal`，见 `src/feishu.js:22-29` 与 `src/feishu.js:459-461`。因此 SDK 的“没有处理器”警告不会进入 `stdout.log`。这会造成一个观测盲区，平台已经推送事件时，本机也可能没有任何提示。

### 6.3 当前桥接的形态整理

`src/feishu.js:372-385` 的 `flattenMenuEvent` 支持两种输入。

- SDK 已经展平的对象，且存在字符串 `event_key` 或对象 `operator`，函数原样返回。
- 尚未展平的 `header`、`event` 信封，函数合并 `header` 与 `event`，并从 `header` 保留 `event_id`。

仓库的 `test/feishu.test.js:1558-1705` 用真实 SDK `WSClient`、真实事件分发器和本地回环 WebSocket 验证了菜单回调。测试断言了 `event_id`、`event_type`、`app_id`、`event_key` 和 `operator` 均到达上层。当前基线没有发现标准事件被常规 SDK 路径变形后丢失的已证实缺陷。

### 6.4 仍需现场区分的结构风险

以下风险尚未证实，但都有明确日志特征。

| 可能形状 | 结果 | 区分方法 |
| --- | --- | --- |
| 事件缺少 `schema`、SDK 走旧分支，菜单字段能展平但 `header.event_id` 未提升到顶层 | 进入 `classifyMenu` 后因缺少 `event_id` 被记为 `menu_event_ignored`、`invalid` | 出现 `menu_event_received` 后紧接 `reason=invalid`，核对事件类型、SDK 版本和桥接构建。不要导出原始事件。 |
| 事件类型并非 `application.bot.menu_v6`，或旧桥接未注册该事件 | SDK 以其警告级别丢弃，桥接全静默设置使本机日志无记录 | 平台事件日志可证明平台是否推送。随后核对故障机安装副本和事件类型配置。 |
| 长连接分片损坏或重组失败 | SDK 记录错误后丢弃，本机因日志级别看不到 | 平台显示推送、桥接无 `menu_event_received`、安装副本正确且普通消息同期正常时，列为待升级排查项。 |
| SDK 展平后 `event_key` 或 `operator` 都没有 | `flattenMenuEvent` 返回空，记录 `menu_event_malformed`、`payload_invalid` | 直接按日志原因处理。 |
| `event_key` 存在但 `operator` 缺失 | 记录 `menu_event_malformed`、`operator_missing` | 核对事件类型和 SDK。 |
| `operator` 存在但 `event_key` 缺失 | 记录 `menu_event_malformed`、`event_key_missing` | 核对菜单动作是否为推送事件。 |

两个菜单同时无反应时，公共链路优先于单个键配置错误。`event_key` 错误只会在事件到达并进入 `classifyMenu` 后产生 `unsupported_key`，不会导致完全没有 `menu_event_received`。

## 7. 按优先级逐项定位

以下顺序基于“普通私聊与 `/new` 完全正常”。

| 优先级 | 检查项 | 支持当前现象的原因 | 决定性观察点 |
| --- | --- | --- | --- |
| P0 | 故障机桥接构建是否包含菜单处理器 | `a1ae926` 之前的旧桥接只注册消息事件，普通私聊与 `/new` 正常，菜单无处理。包版本仍为 `0.1.0`。 | 安装副本的 `src/feishu.js` 中 `application.bot.menu_v6` 计数为 0，即可确定。 |
| P0 | 应用 B 是否在事件配置中加入 `application.bot.menu_v6` | 只订阅 `im.message.receive_v1` 时，消息与 `/new` 正常，菜单不产生平台推送。 | 飞书后台事件配置与平台“事件日志查询”同时核对。点击时平台无该事件推送。 |
| P0 | 应用 B 的相关变更是否真正发布 | 菜单、事件订阅等变更需创建版本、审核并发布才生效。旧在线版本可能只有消息订阅。 | 发布记录、审核状态、版本时间与客户端生效时间一致。发布菜单后预留约 5 分钟。 |
| P0 | 两个菜单是否都配置为“推送事件” | “跳转链接”不会产生菜单事件。“发送文字消息”会把文案当普通消息发出，当前现象与之不符。 | 已发布版本的菜单动作和事件键。两个键必须精确为 `new_session`、`help`。 |
| P1 | 两个桥接是否确实使用不同应用 | 不同应用才可排除同 App ID 集群投递。复制配置可能残留同一 `appId`。 | 两台故障机的 `appId` 指纹必须不同。若相同，优先按同应用多客户端处理。 |
| P1 | 平台日志是否推送、桥接是否收到 | 区分平台未发送、SDK 静默丢弃和桥接已进入处理。 | 平台事件日志有无推送，桥接日志有无 `menu_event_received`。 |
| P1 | 菜单事件形状与 SDK 版本 | 极少数信封差异可导致 `event_id`、`event_key` 或 `operator` 不被识别。 | `menu_event_malformed` 原因码或 `menu_event_ignored` 的 `invalid`。 |
| P2 | `open_id` 菜单发送路径 | 只有事件已入队后才会调用 `sendTextToOpenId`。正常私聊和 `/new` 已经证明配置的 `open_id` 与 `chat_id` 路径基本有效。 | `event_queued` 后出现 `text_delivery_failed`、`stage=menu_command`。 |
| P2 | 应用可用范围与机器人权限 | 正常私聊和 `/new` 已证明当前发布版本在该账号下可接收消息并回复。 | 只有发布新版本后范围或权限回退时才重新成为候选。仍需确认变更后的当前线上版本。 |
| P3 | 飞书客户端版本和缓存 | 旧客户端会隐藏菜单，通常表现为按钮不可见。若按钮可见且能点击，该原因解释力较弱。 | 客户端版本、展示样式、发布等待时间是否超过 5 分钟。 |

应用权限与应用可用范围的解释如下。

- `已证实`：菜单事件 `application.bot.menu_v6` 本身无权限要求。
- `已证实`：普通单聊正常证明“接收用户发给机器人的单聊消息”权限和机器人能力在已发布版本中有效。
- `已证实`：`/new` 有可见回复证明“以应用的身份发消息”权限在 `chat_id` 模式有效。
- `已证实`：发送 API 要求用户在机器人可用范围内。普通私聊与 `/new` 正常证明该账号至少在消息链路上可用。
- 若两个菜单能显示但不能点击出事件，先核对事件订阅与发布，不先怀疑接收或发送权限。

客户端差异如下。

- `已证实`：可切换菜单要求飞书 `5.27+`，低于该版本不展示。悬浮菜单要求 `7.22+`，低于该版本不展示。“发送文字消息”动作也只支持 `7.22+`。
- `已证实`：发布后菜单在设备上可能有延迟，官方建议等待约 5 分钟。
- `已证实`：官方文档没有把移动端与桌面端描述为会生成不同结构的 `application.bot.menu_v6`。若两端都看得到并点击同一已发布菜单，客户端平台差异没有足够依据作为首要原因。
- `待核实`：某台设备若仍显示旧菜单，可能是客户端缓存了较早的已发布版本。其后果通常是旧动作或旧事件键，平台推送存在，桥接会留下 `unsupported_key`。

## 8. 普通消息正常而菜单事件丢失的日志判定

先完成一次有顺序的复现。

1. 选定故障应用的本人测试私聊，记录开始时间、客户端平台和精确版本。
2. 发送 `/new`，确认收到正常回复。
3. 分别点击“新建会话”和“帮助”，记录两次点击时间。
4. 再发送一条普通文字，确认私聊链路仍正常。
5. 立即查看应用 B 的飞书开发者后台“日志查询 > 事件日志查询”，以及故障机桥接的安全日志。

飞书官方接收事件文档明确说明，应用未及时收到已订阅事件时，应在开发者后台“日志查询 > 事件日志查询”确认开放平台是否推送了该事件。该记录是区分平台与本地链路的第一证据。

| 观察组合 | 已证明的边界 | 结论或下一步 |
| --- | --- | --- |
| `/new` 有 `event_queued`，菜单点击时平台事件日志没有 `application.bot.menu_v6` | 长连接和消息事件通道正常，平台没有为该点击推送菜单事件 | 查应用 B 是否已订阅 `application.bot.menu_v6`、菜单动作是否为推送事件、相关变更是否审核发布、客户端是否仍显示旧菜单。 |
| 平台有 `application.bot.menu_v6` 推送，故障机没有 `menu_event_received`，安装副本不含菜单处理器 | 平台已发送，旧桥接没有注册该事件 | 根因确定为旧桥接构建。更新到包含菜单支持的构建。 |
| 平台有推送，安装副本包含处理器，故障机没有 `menu_event_received`，同期 `/new` 仍有 `event_queued` | 长连接在点击时仍可接收消息，事件在 SDK 分发前被丢弃或使用了另一应用连接 | 核对故障机 `appId` 指纹与平台应用是否一致，检查是否有旧进程或其它客户端占用同一应用。核对 SDK 版本和安装文件摘要。现有 fatal 日志无法显示 SDK 的“无处理器”警告。 |
| `menu_event_received` 后出现 `menu_event_malformed` | 平台事件已到达桥接，字段整理失败 | 按原因码定位。`payload_invalid` 表示事件无法解析，`event_key_missing` 表示缺少键，`operator_missing` 表示缺少操作人。不要导出原始载荷。 |
| `menu_event_received` 后出现 `menu_event_ignored`、`reason=unsupported_key` | 事件到达且进入菜单准入，事件键不在两个固定值中 | 查已发布菜单动作和 `event_key`。两个值精确为 `new_session` 与 `help`。 |
| `menu_event_received` 后出现 `menu_event_ignored`、`reason=invalid` | 事件键有效，但 `event_id` 缺失或格式不符 | 检查 SDK 展平结果、事件类型和桥接构建。标准 SDK 1.78.0 回环测试已覆盖正常信封。 |
| `menu_event_ignored`、`reason=unauthorized` 且 `stage=operator_id_invalid` 或 `open_id_mismatch` | 事件到达，但操作人字段结构或本人匹配失败 | 核对事件类型、应用和 SDK 版本。当前普通消息正常使整份配置 `open_id` 错配的解释力较低。 |
| `menu_event_ignored`、`reason=duplicate` | 同一个 `menu:<event_id>` 已处理过或正在处理 | 核对是否有平台重投或重复点击。只有看到前一次接受记录时才按幂等处理。 |
| `event_queued` 后出现 `text_delivery_failed`、`stage=menu_command` | 菜单已通过入站和身份检查，失败发生在 `sendTextToOpenId` | 查状态文件中的 `failedCount`、`lastErrorCategory`。`new_session` 对应 `reset_reply_failed` 或 `reset_failure_reply_failed`，`help` 对应 `menu_reply_failed`。重点核对 `open_id` 发送、权限审批、限频和可用范围。 |
| `event_queued` 后没有失败日志，界面仍无消息 | 桥接已调用发送且 API 未抛出本地异常，或日志被截断 | 先确认看的是同一个飞书应用、同一账号、同一私聊和点击时间之后。核对消息历史与客户端同步。当前没有 `menu_reply_sent` 成功日志，这是观测缺口。 |

补充观测限制如下。

- `status.json` 的 `connected` 不是持续心跳。它只证明启动握手曾成功。
- SDK 日志被有意关闭，不能从桥接日志区分“平台没推送”和“SDK 收到但按无处理器警告丢弃”。平台事件日志与安装构建检查可补齐这个缺口。
- 菜单回复成功没有固定成功事件。`event_queued`、无 `text_delivery_failed`、界面出现预期文字三者同时满足时才能确认用户侧送达。
- 日志只输出固定事件名、原因码、阶段、队列长度和安全数值。任何采集命令都不应读取或输出 `appSecret`、完整 `open_id`、完整配置、消息正文或原始事件体。

## 9. 故障机最少采集字段

每次诊断至少记录以下字段。两台电脑分别填写，不合并。

| 字段 | 取值形式 | 用途 |
| --- | --- | --- |
| 桥接安装时间与文件摘要 | 时间、`src/feishu.js` 的 SHA-256 | 比较两台构建是否一致 |
| 菜单处理器标记 | `application.bot.menu_v6` 计数 0 或 1 | 排除 `a1ae926` 之前的旧构建 |
| 包版本和 SDK 版本 | 仅版本号 | 核对桥接位置与 SDK，包版本本身不足以区分菜单功能 |
| 应用 ID 指纹 | `appId` 的 SHA-256 前 12 位 | 确认两个应用确实不同，不暴露完整标识 |
| 密钥存在性 | 布尔值 | 不输出密钥内容 |
| 允许本人数量 | 数字，应为 1 | 核对本地唯一本人约束 |
| 本人 `open_id` 指纹 | 同一应用内的 SHA-256 前 12 位 | 跨机器比较时不做跨应用相等假设 |
| 状态 JSON | 仅状态脚本输出 | 核对安装完整性、进程数量、启动连接和失败计数 |
| 点击时间段日志 | 仅固定安全事件与原因码 | 定位断开发生在哪一层 |
| 平台事件日志查询结果 | 两种事件类型各自“有推送”或“无推送” | 区分平台和本地 |
| 已发布版本与发布完成时间 | 版本号、审核状态、发布时间 | 确认菜单和事件订阅已生效 |
| 可用范围包含关系 | 是或否 | 核对当前发布版本 |
| 事件配置 | 订阅方式、是否含两种事件 | 核对菜单事件是否单独添加 |
| 菜单配置 | 样式、动作、两个事件键 | 确认是“推送事件”且事件键精确 |
| 飞书客户端 | 操作系统、桌面端或移动端、完整版本号 | 核对最低版本和缓存 |
| 故障时间 | 本机时间、点击时间、普通消息时间 | 对应平台日志和本地日志 |

## 10. 故障机只读采集命令

以下命令只读，不发送消息、不访问飞书 API、不改业务文件。输出中不包含密钥或完整身份标识。先确认路径与安装布局符合当前仓库文档。

### 10.1 状态、构建标记与摘要

```bash
cd /path/to/lark_bridge_mac
./scripts/status-mac.sh

APP="$HOME/Library/Application Support/LarkBridgeMac/app"
grep -c 'application.bot.menu_v6' "$APP/src/feishu.js"
node -p "require('$APP/package.json').version"
node -p "require('$APP/node_modules/@larksuiteoapi/node-sdk/package.json').version"
shasum -a 256 "$APP/src/feishu.js"
```

预期判别如下。

- `grep -c` 输出 `0`，故障机桥接不包含菜单处理器，当前现象已有确定解释。
- `grep -c` 输出 `1`，安装副本包含菜单注册，继续按平台事件日志和桥接日志定位。
- 两台机器 `src/feishu.js` 摘要不同但包版本都为 `0.1.0` 时，以摘要和处理器标记判断构建，不能以包版本判断。

### 10.2 配置指纹

```bash
node <<'NODE'
const fs = require('node:fs');
const crypto = require('node:crypto');
const configPath = process.env.HOME + '/Library/Application Support/LarkBridgeMac/config.json';
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const fingerprint = (value) => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
const owners = Array.isArray(config.allowedOpenIds) ? config.allowedOpenIds : [];
console.log(JSON.stringify({
  appIdFingerprint: config.appId ? fingerprint(config.appId) : null,
  secretPresent: typeof config.appSecret === 'string' && config.appSecret.length > 0,
  allowedOpenIdCount: owners.length,
  ownerOpenIdFingerprint: owners.length === 1 ? fingerprint(owners[0]) : null,
  workspaceEnabled: config.workspaceEnabled ?? null,
}));
NODE
```

两台电脑的 `appIdFingerprint` 应不同。不同应用之间的 `ownerOpenIdFingerprint` 不应进行比较相等性判断。

### 10.3 脱敏运行日志

```bash
LOG="$HOME/Library/Logs/LarkBridgeMac/stdout.log"
grep -E '"event":"(bridge_created|bridge_started|startup_failed|event_queued|event_ignored|menu_event_received|menu_event_malformed|menu_event_ignored|text_delivery_failed|reply_finish_failed|final_reply_fallback_sent|copilot_reset_failed|task_processing_failed)"' "$LOG" | tail -n 200
wc -c "$HOME/Library/Logs/LarkBridgeMac/stderr.log"
```

只保留上述固定事件行。不要把完整 `stdout.log`、`stderr.log`、`config.json`、原始事件体、截图中的账号信息、完整 `open_id` 或 `appId` 发到聊天或工单。

### 10.4 平台侧最少核对字段

在应用 B 的开发者后台逐项确认以下字段，不导出原始事件载荷。

- 当前查看的应用确实是故障机 `appIdFingerprint` 对应的应用。
- “事件与回调 > 事件配置”采用长连接，已添加 `im.message.receive_v1` 和 `application.bot.menu_v6`。
- 发布记录中存在包含上述事件与菜单变更的版本，审核已通过并已上线。
- 当前可用范围包含测试本人。
- 两个菜单动作均为“推送事件”，事件键精确为 `new_session`、`help`。
- “日志查询 > 事件日志查询”在两次点击时间附近是否出现 `application.bot.menu_v6` 推送。
- 测试客户端的平台、版本号以及是否已超过发布后约 5 分钟的生效等待窗口。

## 11. 可决定性区分的最小观察集

只需下面五个观察点，就能把当前现象在多数情况下收敛到唯一层。

1. 故障机菜单处理器标记。值为 0 时直接确认旧桥接构建。值为 1 时继续。
2. 两个桥接的 `appId` 指纹。值相同则变为同一应用竞争。值不同则排除同应用竞争。
3. 应用 B 的已发布事件配置与平台事件日志。平台没有菜单推送时，根因位于应用 B 的事件订阅、发布、菜单动作或客户端菜单配置。
4. 平台有推送时查看故障机是否有 `menu_event_received`。没有时位于 SDK 分发、安装构建、应用指纹或另一连接，已有时进入桥接内部分类。
5. 出现 `event_queued` 后查看是否有 `text_delivery_failed` 与 `stage=menu_command`。有则位于 `open_id` 主动发送路径，没有则进入客户端显示与会话核对。

## 12. 当前判断与遗留风险

`已证实` 且应优先处理的部分如下。

- 正常私聊和 `/new` 成功已排除长连接完全离线、消息事件未订阅、机器人发送权限完全缺失和整份配置 `open_id` 明显错误。
- 菜单事件有独立订阅和发布要求。仅订阅消息事件时会复现“普通消息正常、两个菜单均无记录”。
- 旧桥接构建会复现同一现象，且 `0.1.0` 包版本不能区分是否包含菜单能力。
- 当前基线的标准 SDK 1.78.0 菜单信封处理和桥接处理器已由源码、真实 SDK 回环测试及官方事件结构共同支持。

`待核实` 的部分如下。

- 故障机平台日志是否有 `application.bot.menu_v6` 推送。
- 故障机安装副本是否来自 `a1ae926` 或之后构建。
- 两个菜单在已发布版本中的动作和事件键。
- 是否存在旧进程使用相同 `appId`。
- 实际事件如果出现 `menu_event_received`，其后第一个固定原因码是什么。
- `event_queued` 后是否存在 `text_delivery_failed`、`stage=menu_command`。

在这些现场字段返回前，不应把菜单无反应归因为 `open_id` 不符，也不应归因为卡片回调或 CardKit。当前旧链路的首要候选是菜单事件未发布到应用 B、故障机桥接构建缺少菜单处理器，以及菜单动作或事件键未进入已发布版本。

## 13. 飞书官方文档

以下页面均在本次诊断中通过 Web 核验。

- [机器人菜单使用指南](https://open.feishu.cn/document/client-docs/bot-v3/bot-customized-menu?lang=zh-CN)
- [机器人自定义菜单事件](https://open.feishu.cn/document/client-docs/bot-v3/events/menu?lang=zh-CN)
- [使用长连接接收事件](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case?lang=zh-CN)
- [事件概述与订阅流程](https://open.feishu.cn/document/server-docs/event-subscription-guide/overview?lang=zh-CN)
- [步骤三：接收事件与事件日志查询说明](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case?lang=zh-CN)
- [配置应用可用范围](https://open.feishu.cn/document/develop-process/test-and-release-app/availability?lang=zh-CN)
- [发布与审核自建应用](https://open.feishu.cn/document/best-practices/intro-to-custom-app-review?lang=zh-CN)
- [如何获取用户的 Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid?lang=zh-CN)
- [接收消息事件](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive?lang=zh-CN)
- [发送消息 API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=zh-CN)
- [步骤三：接收回调](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks?lang=zh-CN)