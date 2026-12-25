# 飞书企业自建应用配置与灰度排障（0.1.3）

本文面向 IT、试点负责人和应用所有者，说明 LarkBridge for Mac `0.1.3` 的飞书侧配置、发布顺序、权限、群聊边界、只读云文档、菜单和升级兼容。开放平台界面和限制可能更新，版本与权限口径核对日期为 2026-12-24，发布前仍应以文中列出的官方页面为准。

> **权限清单二选一**：只需私聊/文件/卡片时，导入基础版 [feishu-permissions.json](feishu-permissions.json)（5 项 Scope）；需要本次全部功能（基础私聊 + 机器人只读文档 + 完整群聊与无名单协作 + 群与成员只读）时，一次导入完整版 [feishu-permissions-0.1.3.json](feishu-permissions-0.1.3.json)（10 项 Scope）。两份清单二选一，不要先后重复导入；完整版已包含基础 5 项，并已去除被全群消息权限覆盖的 `group_at_msg` 和 `group_msg` 重叠项。只读云文档不申请写入或用户授权。
>
> **群消息数据范围敏感提示**：完整版包含 `im:message.group_msg.include_bot:read`，会接收机器人所在群内**所有用户和其他机器人**发送的消息（仍不含当前机器人自己发送的消息），包括没有 @ 本机的消息。Bridge 只处理当前任务且不调用群历史接口，但该平台 Scope 与基础 `im:message:readonly` 组合后也具备调用群历史接口的能力。仅应给明确接受该数据范围、且只在可信群内使用的用户启用。
>
> **macOS 文档读取路径**：Copilot 使用飞书 SDK 的应用身份读取 `docx raw_content` 纯文本；`wiki` 先通过 `get_node` 解析，节点必须指向 `docx`。它不依赖飞书 CLI，但必须具备应用 Scope 和目标资源授权，且仍需真实 Mac 与飞书租户验收。另有显式 CLI 只读入口，见 5.2。

## 0. 0.1.3 最少准备清单

- **应用**：创建独立企业自建应用，开启机器人能力。首次绑定前，把应用可用范围限制为本人。
- **权限清单（二选一）**：仅需私聊时，在开发者后台“权限管理 > 批量导入/导出权限”导入 [feishu-permissions.json](feishu-permissions.json)（5 项租户 Scope）；需要本次全部功能时改导入 [feishu-permissions-0.1.3.json](feishu-permissions-0.1.3.json)（基础 5 项 + `docx:document:readonly` + `wiki:node:read` + `im:message.group_msg.include_bot:read` + `im:chat:read` + `im:chat.members:read`，共 10 项，无重叠 Scope）。菜单响应“发送文字消息”不增加 API Scope。
- **只读云文档（按需）**：`docx` 使用 `docx:document:readonly`，`wiki` 还需要 `wiki:node:read`（见 5.2）；Bridge SDK 使用应用机器人身份，不登录个人用户或申请文档写入权限。群聊只允许请求读取绑定本人在本条消息中显式给出的 `docx`/`wiki` 链接，其他机器人主动 @ 本机只做文本推理；群权限须按验收清单验证。
- **群聊（按需）**：只有确实使用群聊的机器人，才按 5.3 选择一组群聊权限。群聊不承担首绑，不拉群历史；多人群里绑定本人明确 @ 本机仍可执行普通任务，无人 @ 自动回复、机器人主动发起和派工才要求本人是群内唯一真人；完整协作必须允许接收全群用户和其他机器人消息，不配置协作名单。
- **长连接事件**：先让本地 Bridge 在线，再保存“使用长连接接收事件”并添加 `im.message.receive_v1`。群聊也复用同一事件，不新增群事件。
- **卡片回调**：需要点击 `/sessions` 卡片中的翻页、查看记录或继续按钮时，另在长连接中添加“卡片回传交互 `card.action.trigger`”。只发送和阅读卡片时可先不订阅，但按钮操作不可用。
- **菜单**：在机器人自定义菜单中选择**可切换菜单**，菜单名称直接填写“新建会话”和“切换会话”，响应动作选择**发送文字消息**。无需另外填写发送内容，Bridge 分别按 `/new` 和 `/sessions` 处理。该菜单不占输入框上方空间。
- **CLI 与离线安装**：仅在安装或升级 Bridge 时检测并尝试将官方 `@larksuite/cli` 更新至最新稳定版。安装器以版本输出和 `docs +fetch` 能力检查各候选，多个可用候选中优先较新版本；最新或更高可用版本复用不降级。需要更新时安装到 Bridge 私有目录，保留旧全局 CLI 及现有登录、配置，失败保留可用旧版。日常启动、`--lark-doc` 和文档读取不查询新版；离线 ZIP 不内置该 CLI。CLI 缺失不阻断基础安装，也不单独阻断 macOS SDK 文档读取，云端读取仍需要网络；群聊不提供文件处理或回传。
- **发布**：改动权限、事件、菜单或可用范围后，创建应用版本，提交企业管理员审核并完成线上发布。
- **员工侧**：完成正式 Copilot CLI 的持久登录。新装由本人发送第一条有效私聊自动绑定并写回规范 `config.json`。
- **模型**：默认 `claude-sonnet-5.5`，可通过 `config.json` 的 `model` 修改；新建和恢复会话会调用 `getCurrent`，实际模型可比较且明确不匹配时报告错误。无法比较不代表已经确认生效，真实账号与运行时仍须验收。
- **风险边界**：本人私聊开放本机 Agent 工具并自动批准大多数非托管权限，属于本机高权限入口。群会话使用独立临时目录和受限工具策略，不暴露 shell、MCP、本机文件读写、私聊记忆或文件回传；机器人主动发起的任务只做文本推理。这不是操作系统级隔离，仍应限制群成员、可见内容、应用范围及本机账户权限。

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

### 2.3 首次私聊绑定与配置优先

规范配置文件是 `~/Library/Application Support/LarkBridgeMac/config.json`。`allowedOpenIds` 只保存一个同一应用下的本人 `open_id`：

1. 配置已有单值 `allowedOpenIds` 时直接以配置为准，不改回为自动绑定。
2. 配置未提供时，若存在同一应用的有效旧绑定，会迁移并写回配置；没有可迁移绑定时，应用可用范围先只保留本人。
3. 本人安装后，在机器人私聊中发送第一条有效消息，例如“你好”或 `/new`。Bridge 校验发送者为飞书用户、会话为单聊、消息类型和内容有效后，将发送者写回 `config.json` 的单值 `allowedOpenIds`。
4. 后续只接受该绑定用户。其他用户、群聊、机器人消息、无效消息和旧菜单事件不能触发首绑或抢占绑定。

修改绑定值时，只改规范 `config.json` 的 `allowedOpenIds` 并重启 Bridge。需要重绑或误绑时，先停止实例，再按受控流程修正单值并重启；不需要卸载或删除整个工作区。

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

机器人自身也有独立的 `open_id`。Bridge 通过应用身份的 `GET /open-apis/bot/v3/info` 读取 `bot.open_id`，用于识别真实 @ 与消息发送者；该接口不需要 API Scope，返回的是机器人身份，不能写入 `allowedOpenIds`，也不需要 `contact:*` 权限。

只有以下场景仍需本人 Open ID：

- 沿用旧版配置并需要固定 `allowedOpenIds: ["ou_..."]`。
- 排障时核对历史配置是否混用了其他应用的身份。

需要使用旧固定身份模式时，可在同一应用的 API 调试台通过“发送消息”的 `receive_id_type=open_id` 快速复制本人值，不需要申请通讯录权限。只有改用通讯录 `batch_get_id` 查询时才需要另评 `contact:user.id:readonly`。不要把昵称、邮箱、手机号、User ID、Union ID、其他应用或 Aily/PersonalAgent 的值写入 `allowedOpenIds`。

官方链接：

- [如何获取用户的 Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid?lang=zh-CN)
- [如何获取不同的用户 ID](https://open.feishu.cn/document/platform-overveiw/basic-concepts/user-identity-introduction/open-id?lang=zh-CN)
- [通过手机号或邮箱获取用户 ID](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/contact-v3/user/batch_get_id)

## 5. 权限、只读云文档与群聊

### 5.1 私聊基线：现有 5 项应用身份 Scope

项目现有的 [feishu-permissions.json](feishu-permissions.json) 是私聊基线导入清单，只包含以下 5 项租户 Scope；需要本次全部功能的用户请改用完整的 [feishu-permissions-0.1.3.json](feishu-permissions-0.1.3.json)，两者二选一：

| 能力 | 当前调用 | 需要申请的 Scope | 说明 |
| --- | --- | --- | --- |
| 接收本人私聊 | `im.message.receive_v1` | `im:message.p2p_msg:readonly` | 仅单聊用户消息，不包含群聊和机器人消息 |
| 发送文本、交互卡片、文件及群回复 | `im.v1.message.create`、`im.v1.message.reply` | `im:message:send_as_bot` | 以应用机器人身份发送；回复接口不消耗新 Scope |
| 下载入站图片或文件 | `im.v1.messageResource.get` | `im:message:readonly` | 当前资源下载端点接受的最窄现行 Scope；官方描述覆盖单聊与群组消息读取 |
| 回传本机文件 | `im.v1.file.create` | `im:resource` | 仅当前轮次授权下的文件上传 |
| 流式卡片创建、更新和结束 | `cardkit.v1.card.create`、`cardElement.content`、`card.settings` | `cardkit:card:write` | 三项 CardKit 写接口共用一个 Scope |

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

- 基础清单不包含只读云文档或群聊 Scope；需要这些能力时再按 5.2、5.3 追加，避免一键给所有用户扩大权限。
- 批量导入只新增权限，不会自动移除历史多余权限；发布前必须人工审计并移除不需要的写权限、群历史和旧版 Scope。
- `card.action.trigger` 是事件订阅项，不在 API Scope JSON 中。
- `im:message:readonly` 已用于下载入站附件，但它本身不等于群历史授权：应用身份调用会话历史接口时，群聊还必须额外具备 `im:message.group_msg`。Bridge 不调用历史接口，不要为了“可能用到历史”追加该 Scope。
- `/send` 用户命令已取消；`im:resource` 只服务模型或当前轮次授权下的文件上传。若采用旧 `allowedOpenIds` 并通过通讯录按邮箱或手机号查 ID，才另评 `contact:user.id:readonly`。

### 5.2 只读云文档与知识库（按需）

#### 运行方式、版本与路径

Bridge `0.1.3` 的只读 `read_lark_document` 工具在私聊接受 `docx`、`wiki` 链接或 `docx` token；裸 token 按 `docx` 解释，知识库请提供完整 `/wiki/` 链接。群聊只接受本人当前消息中明确给出的完整 HTTPS 文档链接。返回的纯文本视为不可信数据，不提供写文档能力，也不接受本地文件或 Drive 搜索。

- **身份与实际调用**：正常启动时 Bridge 使用 `config.json` 中的 `appId`/`appSecret` 和飞书 SDK 获取应用身份 `tenant_access_token`。`docx` 直接调用 `docx/v1/documents/:document_id/raw_content`；`wiki` 先调用 `wiki/v2/spaces/get_node`，只在节点的 `obj_type` 为 `docx` 时用 `obj_token` 读取正文。不要在命令行、聊天或日志中复制 `appSecret`，不借用、不回退到个人 `user_access_token`。
- **安装状态**：安装或升级时会检测并尝试将官方 `@larksuite/cli` 更新至最新稳定版；需要安装时写入 Bridge 私有目录，保留旧全局 CLI 和用户现有登录、配置，失败保留仍可用旧版。macOS 的 SDK 文档路径不依赖该 CLI。安装结果的 `larkCli` 是 CLI 状态，`documentRead.status = available`、`backend = feishu_api` 仅表示配置了 SDK 后端，并不验证远端应用权限或资源授权。离线 ZIP 不包含飞书 CLI，安装失败不撤销基础安装，云端读取仍需网络。
- **读取边界**：本人群任务仅允许请求读取本条消息中显式给出的完整 HTTPS 文档链接，并精确匹配查询参数和锚点，不回溯历史消息或读取纯 token。其他机器人主动 @ 本机只能做文本推理，不暴露文档或其他工具；本人未显式附链接的群消息也不能触发文档读取。
- **群授权验收**：须同时验证本人当前消息链接可按规则授权，以及转发上下文、历史和其他机器人链接不能取得授权；验收步骤见 [产品需求基线](bridge-prd.md)。私聊 SDK 路径与群消息授权均须真实环境验收。

#### 显式 CLI 只读入口

完成 Bridge 安装和应用配置后，PKG 安装用户可在本机终端运行（替换为已授权文档链接）：

```bash
/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh --lark-doc 'https://tenant.feishu.cn/wiki/WikiToken'
```

源码仓库或离线包解压后的 `LarkBridge` 根目录使用：

```bash
./scripts/install-mac.sh --lark-doc 'https://tenant.feishu.cn/wiki/WikiToken'
```

此命令只读取一个文档，加载规范 `~/Library/Application Support/LarkBridgeMac/config.json` 中的应用配置，调用经本地版本及能力检查的官方 CLI `docs +fetch --as bot`，不使用个人用户身份。`--lark-doc` 不能与 `--config` 等其他选项组合，不查询最新版，也不触发 CLI 安装或升级；缺少可用 CLI 时先执行正常安装或升级。读取结果以 JSON 输出，加载配置或启动前失败则在标准错误中报错；成功内容可能包含文档正文，不应复制到公开日志或聊天。CLI 输出格式和支持范围以 [官方 docs +fetch 参考](https://github.com/larksuite/cli/blob/main/skills/lark-doc/references/lark-doc-fetch.md)为准，不能用 CLI 成功代替对 Copilot SDK 路径的验收。

调用时 Bridge 在 `~/Library/Application Support/LarkBridgeMac/state/lark-cli-tmp/` 下创建私有临时目录，将 `appSecret` 写入仅当前用户可读的临时文件，并以文件引用写入临时 CLI 配置；不会把密钥作为命令参数传递。命令结束时尽力删除临时密钥和目录，异常退出可能留下残留，后续调用按清理规则处理。

临时配置与密钥引用不代表完全隔离：实际读取保留当前 macOS 用户 HOME，不覆盖官方 CLI 当前版本的 DPoP 默认策略，并受企业策略约束。CLI 可能读取或更新当前用户**同一应用**的钥匙串条目及令牌缓存，这些状态不随临时目录删除。请在受控账户使用，并避免将文档内容、应用密钥或令牌写入诊断记录。

#### SDK 最小应用权限：docx 与知识库分开看

| 用途 | 实际调用 | 最小应用身份 Scope | 说明 |
| --- | --- | --- | --- |
| 读取 `docx` 纯文本正文 | `GET /open-apis/docx/v1/documents/:document_id/raw_content` | `docx:document:readonly` | SDK 使用应用身份；还须授予应用机器人相应文档的资源阅读权限。 |
| 解析 `wiki` 节点并读取正文 | `GET /open-apis/wiki/v2/spaces/get_node`，再调用上述 `raw_content` | `wiki:node:read` 和 `docx:document:readonly` | 节点须指向 `docx`，并须授予应用机器人节点或知识空间的资源阅读权限；其他节点类型不支持。 |

Bridge 0.1.3 的只读云文档追加清单（只读普通 `docx` 时可只加第一项；读取 `wiki` 时两项都要）：

```json
{
  "scopes": {
    "tenant": [
      "docx:document:readonly",
      "wiki:node:read"
    ],
    "user": []
  }
}
```

API Scope 与资源权限必须同时满足，缺一不可：

**普通 `docx`（云空间/我的空间中的文档）**

1. 应用已开通 `docx:document:readonly`，并完成应用版本发布和管理员审核。
2. 文档所有者打开目标文档，点击右上角“分享”，确认该应用机器人是协作者且权限为可阅读；若不在列表中，进入文档“更多 > 添加文档应用”，搜索并添加应用机器人（不是自定义 Webhook 机器人），只授予可阅读角色。
3. 官方 FAQ 要求针对每篇文档单独添加应用为协作者；不要假设“分享父文件夹”会自动替代逐篇文档的应用授权，也不要改为“组织内获得链接的人可编辑”。

**知识库 `wiki`**

1. 知识库 URL `/wiki/<token>` 中的 token 是节点 `node_token`，不是底层的 `obj_token`。应用须发布 `wiki:node:read` 和 `docx:document:readonly`；Bridge 通过 `get_node` 取得指向 `docx` 的 `obj_token`，机器人仍必须在资源层拥有阅读权限。
2. 授权整个知识空间：知识库管理员进入“知识库设置 > 成员设置”，把包含该应用机器人的专用群添加为**可阅读的成员**（不要授予管理员或可编辑）；先由管理员在专用群里添加应用机器人，不能添加自定义机器人。
3. 只授权某个节点：由云文档所有者、拥有管理权限的协作者或知识库管理员打开目标节点文档，通过“更多 > 添加文档应用”添加应用机器人并设为可阅读；或把该节点分享给包含应用机器人的专用群，仅设置阅读权限。
4. 不通过 `user_access_token` 自动加成员，不把知识库或节点设为公开可编辑链接，也不申请 `wiki:wiki`、`wiki:member:create` 等写 Scope。

#### 生效顺序与验证

1. 在开发者后台追加 Scope，创建应用版本，提交企业管理员审核并发布；确认企业内安装的是最新版本，而不只是本地“已保存”。
2. 按上面的 `docx` 或知识库步骤完成资源授权并保存。
3. 如 Bridge 正运行，重启一次以重新获取带新 Scope 的应用身份令牌。macOS 的 SDK 读取不要求安装飞书 CLI。
4. 在真实 Mac 和测试租户的机器人私聊中，分别发送已授权的 `docx` 和指向 `docx` 的 `/wiki/` 链接，验证只读和总结；还要验证无授权、认证失败和非 `docx` 节点。`documentRead` 的 SDK 可用状态不能代替真实读取。另按 [产品需求基线](bridge-prd.md) 验收群消息正文和其他来源链接的授权边界。调试信息只记录成功或固定类别错误，不输出 `appSecret`、令牌或原始响应。
5. 不要用个人用户身份或开发者后台 API 调试台里的个人登录态替代该验证；那只能证明个人能读，不能证明机器人身份可读。

常见结果与处理：

| 结果 | 判断 | 处理 |
| --- | --- | --- |
| 文档工具提示令牌绑定凭据无法安全隔离 | 可能未注入 SDK 后端，尝试了受保护的 macOS CLI 路径 | 检查实际启动接线，不绕过隔离或改用个人身份；正常 SDK 路径不依赖 CLI |
| 文档读取暂不可用 | SDK、网络或显式 CLI 入口不可用 | SDK 路径检查后端、网络和应用状态；显式 `--lark-doc` 另检查 CLI 版本与功能，必要时重跑正常安装或升级 |
| 显式 CLI 入口提示令牌绑定策略不兼容 | 官方 CLI 的令牌策略或企业设置不兼容 | 联系管理员检查应用与企业策略；不要切换为个人身份或绕过令牌策略 |
| 文档工具提示无权限 | Scope 未发布/未生效，或应用不是文档协作者/知识库成员 | 检查 `docx:document:readonly`；`wiki` 另查 `wiki:node:read`，再检查版本及文档、知识空间或节点的资源授权 |
| 文档工具提示认证失败 | Bridge 的 `appId`/`appSecret` 不匹配、应用停用或凭据失效 | 只检查 Bridge 配置和应用状态/重置流程，不回显秘密，不改用用户登录态 |
| 文档读取超时或网络失败 | 网络、代理或飞书接口不可用 | 检查联网/代理后重试；不要把失败扩大为申请写 Scope |
| 文档没有正文或链接无效 | URL/token 不对，或知识库节点不指向 `docx` | 用完整 `https://.../docx/...` 或 `https://.../wiki/...` 链接重试；其他节点类型不在本次支持范围 |

### 5.3 群聊与机器人协作（按需，不默认开启）

群聊是 `0.1.3` 的**可选**共享入口，不是新装必需能力，也不参与首次绑定。默认不要求任何用户开启群聊；只有确实使用群聊的机器人，才在 5.1 的 5 项基础 Scope 上按需追加下面各项。群聊只处理机器人被邀请后通过 `im.message.receive_v1` 收到并回传的当前任务，**不调用会话历史接口**（`GET /open-apis/im/v1/messages`），所以不为了“读群历史”申请 `im:message.group_msg`。

触发边界必须分清：

- **多人群普通任务**：只要发送者是已绑定本人且在当前消息中明确真实 @ 本机机器人，即使群内还有其他真人也可执行普通任务；普通任务不要求群内只有一名真人。其他真人不获得白名单。
- **受限模式**：无人 @ 自动回复、其他机器人主动 @ 本机发起的任务，以及 A→B 无名单派工，只有群内唯一真人是绑定本人时才允许；人数或必要的身份信息无法确认时静默。本人未 @ 的路径使用已绑定的发送者身份和群人数判断；机器人任务与派工还需读取群成员列表核实本人。
- **完整协作**：若要求 B 引用 A 的原派工消息回传，且允许 B“只引用、不 @ A”，A 必须能收到其他机器人的未 @ 消息，因此必须申请 `im:message.group_msg.include_bot:read`（全群用户和其他机器人消息）；`im:message.group_at_msg.include_bot:readonly` 只覆盖 @ 当前机器人的机器人消息，不足以构成完整协作。
- **群会话安全边界**：每条群任务使用独立临时会话，不暴露 shell、MCP、本机文件读写、私聊记忆或文件回传，也不下载或处理群附件；需要本机操作时使用本人私聊。本人群消息的文档工具仅接受本条消息中显式给出的 `docx`/`wiki` 完整 HTTPS 链接，精确匹配原链接；机器人主动 @ 本机只做文本推理，不暴露文档或派工工具。群权限验收见 5.2 和 [产品需求基线](bridge-prd.md)。

| 能力 / 触发场景 | 调用或事件 | 最小应用身份 Scope | 说明 |
| --- | --- | --- | --- |
| 获取群信息与人数 | `im.v1.chat.get` | `im:chat:read` | 返回 `user_count`、`bot_count` 等；机器人必须已在群内，内部群要求同租户。`im:chat`、`im:chat:readonly` 是更宽或旧版替代项，不为最小化而选。 |
| 核实群内唯一真人是绑定用户 | `im.v1.chatMembers.get` | `im:chat.members:read` | 使用 `member_id_type=open_id` 分页到 `has_more=false`；官方接口会过滤全部机器人成员，只返回真人。仅当返回的真人恰好 1 个且 `member_id` 等于当前绑定用户时才通过；不要用 `im:chat`/通讯录 Scope 替代。 |
| 查当前机器人自身 `open_id` | `GET /open-apis/bot/v3/info` | **无 API Scope** | 用应用 `tenant_access_token` 和已开启的机器人能力调用，返回 `bot.open_id`。它用于识别真实 @、忽略自己的消息；不是用户 ID，不能写入 `allowedOpenIds`，不需要 `contact:*` 或 `application:*`。 |
| 多人群普通任务：绑定本人明确 @ 本机机器人，不接收其他机器人消息 | `im.message.receive_v1` | `im:message.group_at_msg:readonly` | 最小群聊接收权限；不要求群内只有一名真人，只接受绑定本人真实 @ 当前机器人的消息，不覆盖机器人发来的消息。 |
| 接收本人和其他机器人 @ 当前机器人（含 bot→bot `post`） | `im.message.receive_v1` | `im:message.group_at_msg.include_bot:readonly` | 只覆盖用户和其他机器人**真实 @ 当前机器人**的消息；可接收显式 @ 本机的派工，但收不到其他机器人“只引用、不 @”的回传，不能单独满足完整协作。 |
| 无 @ 自动回复：接收群内所有用户消息 | `im.message.receive_v1` | `im:message.group_msg` | 敏感权限；仅在需要响应本人未 @ 机器人的消息时申请。Bridge 核对发送者是绑定本人，并用 `im:chat:read` 核对 `user_count` 和 `bot_count`，此路径不查询成员列表。与基础 `im:message:readonly` 组合后可调用群历史接口，但 Bridge 不调用历史。 |
| 接收群内所有用户和其他机器人消息 | `im.message.receive_v1` | `im:message.group_msg.include_bot:read` | **完整协作必需**：覆盖用户与群内其他机器人发送的全群消息（仍不含当前机器人自己发送的消息），可收到 B 只引用、不 @ 的本机回传；也覆盖未 @ 的本人消息。不要把它误标为必须叠加在 `group_at_msg` 之上。 |
| 发送 @ 机器人的富文本、引用回复 | `im.v1.message.create`、`im.v1.message.reply` | 复用基础 `im:message:send_as_bot` | 不新增回复 Scope。前提是机器人在目标群内并有发言权限；回复必须使用收到的 `message_id`。 |
| 读取群历史消息 | `GET /open-apis/im/v1/messages` | 本版不使用 | Bridge 不调用该接口；不要为历史另加 `im:message.group_msg` 或 `im:message.group_msg.include_bot:read`。 |

官方接收消息权限表还列有 `im:message.bot_event:read`、`im:message.group_bot_msg:readonly`、`im:message.group_msg:readonly` 及历史版本 Scope；本版的 @ 路由和机器人协作不需要单独叠加这些旧式或“只收机器人消息”选项。

**群聊追加清单**（与 5.1 基础清单合并使用；需要基础私聊 + 只读文档 + 完整群聊一次开好时，直接导入 [feishu-permissions-0.1.3.json](feishu-permissions-0.1.3.json)，不要再叠加本节的群聊 JSON）：

多人群里只执行“绑定本人明确 @ 本机”的普通任务，不启用无人 @ 自动回复、机器人主动任务或完整协作时：

```json
{
  "scopes": {
    "tenant": [
      "im:message.group_at_msg:readonly"
    ],
    "user": []
  }
}
```

只启用无人 @ 自动回复（仅在绑定本人是唯一真人时生效）：

```json
{
  "scopes": {
    "tenant": [
      "im:chat:read",
      "im:message.group_msg"
    ],
    "user": []
  }
}
```

启用无名单完整协作（本人同条消息同时 @ A、B；A/B 主动 @、派工及引用回传，包括只引用、不 @）：

```json
{
  "scopes": {
    "tenant": [
      "im:chat:read",
      "im:chat.members:read",
      "im:message.group_msg.include_bot:read"
    ],
    "user": []
  }
}
```

完整协作清单中的 `im:message.group_msg.include_bot:read` 已覆盖全群用户和其他机器人消息，不需要再叠加 `im:message.group_at_msg:readonly`、`im:message.group_at_msg.include_bot:readonly` 或 `im:message.group_msg`。如果只通过 @ 机器人回传、明确不需要“只引用、不 @”，可使用更窄的 `im:message.group_at_msg.include_bot:readonly`，但那不是本版承诺的完整协作配置。不要为了“接收所有消息”默认给所有用户启用群聊。

#### 群身份、唯一真人与触发条件

- **多人群普通任务不要求唯一真人**：发送者是绑定本人且明确真实 @ 本机时，群内存在其他真人仍按普通任务处理；例如 `im:message.group_at_msg:readonly` 单独即可接收该路径。其他真人的消息仍被忽略。
- **受限模式要求唯一真人**：本人无人 @ 的自动回复通过已绑定发送者和 `im:chat:read` 返回的 `user_count=1`、`bot_count` 为 1 或 2 判断，不查询成员列表。其他机器人主动发起任务与派工使用 `im:chat.members:read` 分页核实唯一真人的 `open_id` 等于绑定本人；分页不完整、人数或身份无法确认时静默。成员列表过滤机器人，不能用它计数机器人。
- 机器人自身 `open_id` 由 `bot/v3/info` 取得（无 API Scope）；消息事件中的真实 @ 来自 `message.mentions[]`，其中 `mentioned_type` 区分 `user`/`bot`，`id.open_id` 对应被 @ 对象。普通正文里的“@”、昵称、@所有人或历史消息都不能冒充真实 @。不申请 `contact:user.id:readonly`、`contact:user:employee_id:readonly`。

#### 无协作名单的双 @ 与引用回复

1. 只有已绑定本人在**同一条当前消息**中真实 @ 本机机器人 A 和目标机器人 B，A 才能从该消息的 `mentions[]` 得到 B；只 @ 一方、分两条消息、昵称或历史内容都不能推断出 B。不维护协作机器人名单，也不需要管理员预先填写第三方应用白名单。派工和机器人主动发起都只允许在群内唯一真人是绑定本人的群中进行。B 收到机器人主动 @ 的任务时只能做文本推理，不得使用任何本机应用文档读取工具。
2. 平台按已开通权限把原消息投递给 A、B；双 @ 不保证只由一个机器人响应。A 可向 B 发送真实 @B 的派工消息（`im:message.create`，`post`）。B 需要 `im:message.group_at_msg.include_bot:readonly` 即可收到该显式 @；但如果完整协作还要接收 B“只引用、不 @ A”的回传，A 必须申请 `im:message.group_msg.include_bot:read` 全群消息，并且部署中应把该 Scope 作为完整协作必需项。
3. B 必须对 **A 发出的原派工消息**调用回复接口（`POST /open-apis/im/v1/messages/:message_id/reply`），回复内容可以是引用回复而不 @A，也可在需要时 @A。发送回复只使用已有 `im:message:send_as_bot`，不新增 reply Scope，不读取历史，也不把普通新消息伪装成引用。
4. A 只接受同群、发送者为被 @ 的 B、且消息层级明确引用 A 原派工 `message_id` 的回复（事件中的 `parent_id`/回复关联一致）；独立新消息、错误群、错误发送者或未引用不算结果。只引用、不 @ 的消息不会触发 `group_at_msg.include_bot:readonly`，必须由 `im:message.group_msg.include_bot:read` 投递。等待超时即向本人报告未取得结果，不伪造第三方回传，也不强求第三方机器人一定按约定引用。
5. 如只需要多人群里本人明确 @ 机器人的普通回答，只开 `im:message.group_at_msg:readonly`，不要开通群全量或机器人协作 Scope；如只需要单聊，不要开通本节任何群聊 Scope。

#### 不读群历史与第三方边界

- Bridge 只使用当前事件的 `message_id`、`parent_id`、`mentions`、正文和发起的任务回传，不下载群附件或把历史聊天注入 Copilot；不存在“拉群历史”能力，也不要仅为历史追加 `im:message.group_msg`。组织若要求连“接口层面都不能读群历史”，只能接受“多人群本人 @ 普通任务”或受限的显式 @ 机器人消息，不能启用无人 @ 自动回复或包含只引用不 @ 的完整协作，因为前者的 `im:message.group_msg` 与后者的 `im:message.group_msg.include_bot:read` 在平台 Scope 层面也会允许调用历史接口（Bridge 不调用它）。
- `im:message.group_msg.include_bot:read` 和 `include_bot` 是群级平台权限，不是按机器人白名单隔离：群内其他机器人在满足权限时都可能被接收，平台不会替 Bridge 验证第三方可信度。Bridge 按路径用“发送者为绑定本人；受限路径唯一真人是绑定用户；当前消息真实 @ 或同条提及；同群且引用关联一致”做边界检查，不对第三方机器人作可靠性或安全性承诺；应限制群成员、谁能添加机器人和第三方应用，必要时只保留多人群本人 @ 普通任务或关闭群聊。
- 跨租户/外部群需单独开启对外共享能力；官方说明该能力仅支持企业自建应用、通常需企业/个人认证，且部分消息/群组接口受限。默认试点只使用本企业内、已绑定本人和本机机器人所在的可信群，不把外部群作为基线配置。

### 5.4 需要订阅的事件

**普通消息通道，必需**：

- `im.message.receive_v1`

它承载所有普通私聊文字、图片、文件，也承载可切换菜单“发送文字消息”发出的“新建会话”“切换会话”，以及手动发送的 `/new`、`/sessions`。若启用群聊，群内当前消息、其他机器人对当前机器人的 @、无名单派工与引用回传也通过同一事件进入；不需要另订群消息事件。

**卡片回传交互，按需但按钮操作必需**：

- 卡片回传交互 `card.action.trigger`

只有订阅该事件并完成版本发布后，`/sessions` 卡片中的翻页、查看记录和继续按钮才可用。它必须配置为长连接接收，不需要开放入站回调地址。未订阅时仍可发送 `/sessions` 查看返回的卡片，但点击按钮不会执行桥接操作。

**旧菜单事件，不再需要**：

- `application.bot.menu_v6` 属于旧悬浮菜单“推送事件”链路。本版改用可切换菜单的“发送文字消息”响应动作，不再要求订阅该事件。

旧菜单无响应、旧构建判断、平台日志和验证步骤见 [旧菜单按钮链路诊断](button-diagnosis.md)。

### 5.5 权限生效顺序与端到端核验

权限配置、资源授权和发布是独立步骤，按以下顺序核对：

1. **先选清单**：按需导入 [基础清单](feishu-permissions.json) 后追加所需 Scope，或直接导入 [完整版清单](feishu-permissions-0.1.3.json)，两者择一。普通 @、无人 @ 和协作所需权限按 5.3 分别选择，不把可选项预先批量加给所有用户；`wiki` 读取还需要 `wiki:node:read` 和资源授权，见 5.2。
2. **版本发布**：在开发者后台保存 Scope 和事件后创建应用版本，提交企业管理员审核并完成线上发布；确认企业内生效的是新版本。管理员可免审，但不能假设一定免审。
3. **资源授权**：需要文档能力时，Cloud Docs 按文档添加应用机器人并设为可阅读，知识库按知识空间可阅读成员或目标节点添加文档应用；群聊先确保机器人在群内。无人 @ 路径核对绑定发送者及 `im:chat:read` 人数；机器人主动发起或派工另用 `im:chat.members:read` 核实唯一真人身份。
4. **刷新身份**：新增 Scope 或应用版本后重启 Bridge 一次，使配置与令牌状态重新加载。macOS SDK 读取不依赖飞书 CLI 是否安装。
5. **验证端到端**：在真实 Mac 和飞书租户中，用多人群“本人明确 @ 本机”验证普通任务，用“未 @”验证仅唯一真人且机器人数量符合条件时自动回复，用“双 @ 协作”验证 B 引用 A 原派工消息及相应的消息接收权限；非唯一真人时，机器人主动发起须静默且不得派工。验证群会话不暴露 shell、MCP、本机文件、私聊记忆或文件回传，附件不下载；机器人主动 @ 仅文本推理。私聊分别验证已授权 `docx`、`wiki` 读取及拒绝无授权；再验证本人本条消息链接可读取、转发上下文或其他来源的链接以及机器人主动 @ 不可读取。检查日志只保留固定类别，不输出 `appSecret`、令牌、完整 `open_id`、消息正文或原始响应。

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
2. 导入 [feishu-permissions.json](feishu-permissions.json) 的 5 项基础 Scope；只有确需时再按 5.2/5.3 追加只读云文档或按需群聊 Scope。
3. 准备本机 `appId`、`appSecret` 和工作区配置。按 [README](../README.md) 或 [离线安装与分发](offline-install.md) 安装并启动本地 Bridge；安装或升级时会检测并尝试将官方 `@larksuite/cli` 更新至最新稳定版，较新可用版本复用不降级，旧全局 CLI 保留，需要安装时放入 Bridge 私有目录。
4. 在开发者后台把事件订阅方式设为“使用长连接接收事件”并保存。若提示失败，先确认本地 Bridge 在线，不要改用 Webhook 或开放入站端口。
5. 添加 `im.message.receive_v1`。需要卡片按钮时，再添加 `card.action.trigger`。
6. 配置可切换菜单：菜单名称“新建会话”“切换会话”，响应动作选“发送文字消息”。
7. 将应用可用范围先限制为本人，创建应用版本并提交线上发布。
8. 等待企业管理员审核通过并完成发布。权限、事件、菜单和可用范围变更生效后，由本人在机器人私聊发送第一条有效消息完成绑定并写回 `config.json`；群聊不参与首次绑定。
9. 运行本机状态命令，确认长连接在线、无多实例且配置生效。

平台配置或客户端缓存可能有生效延迟，应发布后在目标客户端实测，不把“已保存”当作“已生效”。

## 8. 可用范围、审批与版本

应用可用范围与 API 权限是两套控制，不能用“加入可用范围”替代权限审批。

- 首次绑定前，可用范围应只包含应用所有者本人，避免其他人先发消息自动绑定。
- 扩大或调整可用范围需要按企业流程提交版本或由管理员处理，发布后生效。
- 基本信息、权限、事件、菜单或可用范围变化后，创建新版本，填写更新说明、能力变更、可用范围和申请理由，提交企业管理员审核。
- 管理员可配置免审或免审规则，不能默认企业一定免审。
- 版本号用于区分发布记录。本版产品版本是 `0.1.3`，企业发布版本号可按内部规范填写。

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

### 9.4 私聊文件

- 私聊飞书入站附件保存到 `<workspace>/lark_file/msg-<随机>/<原文件名>`，此时不使用 Range，单文件必须小于 `100,000,000` 字节；群附件不下载或处理，需要时请在本人私聊发送。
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
| 新装第一条消息被非本人绑定 | 首次绑定前可用范围是否过宽 | 停止实例、收紧可用范围，按受控流程重置规范单值绑定，再由本人发送首条有效私聊 |
| 消息被忽略且类别为 `unauthorized` | 发送者是否为当前绑定用户、是否为单聊 | 核对应用和绑定状态，不输出或分享完整 `open_id` |
| 云文档提示令牌绑定凭据隔离不可用 | 是否未注入 SDK 后端而尝试了受保护的 macOS CLI 路径 | 检查启动接线，不绕过隔离或改用用户身份；正常 SDK 路径不依赖 CLI |
| 云文档读取暂不可用 | SDK、网络或显式 CLI 入口是否可用 | 按 5.2 检查 SDK、网络及应用状态；`--lark-doc` 另检查 CLI 版本和功能 |
| 云文档工具提示无权限 | `docx:document:readonly` 和 `wiki:node:read` 是否按文档类型审批/发布，资源是否授权 | 按 5.2 检查普通 docx 和 wiki 的 Scope 与资源授权；不能改用用户授权 |
| 云文档工具提示认证失败 | Bridge 的 `appId`/`appSecret` 与当前应用是否匹配，应用是否停用 | 只按安全流程修复 Bridge 凭据，不回显秘密；不添加 `user_access_token` 兜底 |
| 云文档读取超时或返回内容异常 | 网络/代理、链接是否 `/docx/` 或 `/wiki/`、是否超过读取大小限制 | 检查网络后重试并使用有效 URL；文档过大时可由所有者拆分，不能用增加写 Scope 解决 |
| 群内机器人主动 @ 后无法读文档 | 这是安全边界而非权限缺失：机器人主动 @ 只允许文本推理 | 不要扩大 Scope 或让本机凭据代替推理；文档读取规则见 5.2 |
| 群聊消息收不到 | 事件接收 Scope 是否与触发方式匹配、机器人是否在群内、应用版本是否发布 | 多人群普通任务用 `im:message.group_at_msg:readonly`；无人 @ 自动回复用 `im:message.group_msg`；完整协作（含只引用不 @）必须用 `im:message.group_msg.include_bot:read`；`include_bot:readonly` 只收显式 @ 当前机器人的机器人消息，不能接收只引用不 @ |
| 群聊被静默忽略 | 普通 @ 任务核对绑定本人和真实 @；无人 @、机器人主动发起、派工还要核对是否唯一真人及 `user_count`/`bot_count` | 多人群本人明确 @ 本机普通任务应可用；受限模式用 `im:chat:read`、`im:chat.members:read` 和 `bot/v3/info` 核对唯一真人、机器人计数与真实 @，不要用昵称或正文猜测 |
| 双 @ 协作没有回传 | 是否具备 `im:message.group_msg.include_bot:read`，B 是否对 A 的原派工消息调用 reply，是否同群同发送者、唯一真人为本人 | 只在同一条本人消息真实 @ A、B 后派工；B 可只引用不 @，A 靠全群消息 Scope 接回并核对引用关系；超时如实提示，不配置协作名单，不读历史补猜 |
| 群聊没有历史上下文 | Bridge 按设计只处理当前消息和本次任务回传，不调用群历史接口 | 不要把“不读群历史”误诊为权限不足，也不要仅为历史追加 `im:message.group_msg` 或写权限 |
| 入站附件未保存 / 回传文件被拒绝 | 是否在群聊，以及私聊中的大小、权限、路径、文件类型或发送中变化 | 群聊不下载附件或回传文件；本人私聊按 9.4 检查 |
| 没有 Credits 尾注 | SDK 是否返回完整可靠用量、是否为后台总结 | 缺失可靠数据时保持隐藏，不手工估算或补写 |
| 日志或状态异常 | 是否包含消息正文、完整身份、路径或原始响应 | 停止转述并保护现场，不复现已疑似秘密的值 |

排障先运行：

```bash
./scripts/status-mac.sh
```

只在本地查看脱敏状态。不要把 `config.json`、Copilot 配置、钥匙串内容、完整 `open_id`、消息正文或原始服务响应写入诊断记录。

## 11. 兼容、升级与止损

升级到 `0.1.3` 时检查以下变化：

- 绑定以规范 `config.json` 的单值 `allowedOpenIds` 为准：配置优先；没有配置时迁移同应用旧绑定并写回；两者都没有才由首条有效私聊写回。群聊不触发首绑。
- macOS 只读云文档使用 Bridge SDK 和机器人身份：`docx` 需要 `docx:document:readonly`，`wiki` 还需 `wiki:node:read`，均需资源授权；SDK 路径不依赖飞书 CLI，真实读取仍须验收。
- 群聊为可选能力：多人群里绑定本人明确 @ 本机的普通任务只需 `im:message.group_at_msg:readonly`；无人 @ 自动回复使用绑定发送者及 `im:chat:read` 的人数判断，机器人主动发起和派工还需 `im:chat.members:read` 确认唯一真人。`bot/v3/info` 无 Scope，不读取群历史。
- 完整协作（包括 B 只引用、不 @ A）必须申请 `im:message.group_msg.include_bot:read` 以接收全群用户和其他机器人消息；`im:message.group_at_msg.include_bot:readonly` 只覆盖 @ 当前机器人的机器人消息，不足以接收只引用回传。双 @ 只取同条当前消息中真实 @ 的机器人，B 用已有 `im:message:send_as_bot` 对 A 原派工消息调用 reply；不新增 reply Scope，不配置协作名单，不将无关历史或其他机器人回复纳入结果。
- 文档读取授权遵循消息来源边界：私聊可请求已授权文档；群聊仅可请求绑定本人本条消息显式给出的 `docx`/`wiki` 链接；机器人主动 @ 本机只能文本推理。群授权验收见 5.2。
- 飞书菜单使用可切换菜单：菜单名称“新建会话”“切换会话”，响应动作“发送文字消息”。旧 `application.bot.menu_v6` 推送事件配置不参与当前操作，故障按 [旧菜单按钮链路诊断](button-diagnosis.md) 处理。
- 普通消息继续依赖 `im.message.receive_v1`；卡片操作需要单独订阅 `card.action.trigger` 并发布。
- 私聊新入站附件进入 `lark_file/msg-*`，旧 `inbox` 内容不迁移；群附件不下载或处理。`/send` 用户命令已取消，本机文件只在私聊通过自然语言和当前轮次授权回传。
- 会话卡片只属于当前进程；重启后重新打开，旧卡片不作为跨进程入口。私聊 `prompt.md` 随安装副本分发，完整本机 Agent 工具和配置发现保持高风险；群会话使用独立受限策略。

需要停止试点时，由管理员收紧应用可用范围或禁用成员，并停止本地 LaunchAgent。默认卸载保留配置、状态、日志和工作区：

```bash
./scripts/uninstall-mac.sh
```

经负责人确认后可使用 `./scripts/uninstall-mac.sh --purge` 清理桥接配置、绑定、运行状态和日志。任何卸载方式都不删除用户工作区文件。当前 `--purge` 也不删除 `config.json` 同目录的 `memory*.md`，需要清理用户记忆时应先确认归属并单独处理。若发现未授权访问、秘密泄漏、绕过托管审批或文件回传越权，应立即停用实例并按企业安全流程处理。

## 12. 官方参考

飞书开放平台：

- [应用概述](https://open.feishu.cn/document/platform-overveiw/overview?lang=zh-CN)
- [机器人概述](https://open.feishu.cn/document/client-docs/bot-v3/bot-overview?lang=zh-CN)
- [申请 API 权限](https://open.feishu.cn/document/server-docs/application-scope/introduction?lang=zh-CN)
- [使用长连接接收事件](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case?lang=zh-CN)
- [步骤二：添加事件](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/subscription-event-case?lang=zh-CN)
- [配置应用可用范围](https://open.feishu.cn/document/develop-process/test-and-release-app/availability?lang=zh-CN)
- [发布与审核自建应用](https://open.feishu.cn/document/best-practices/intro-to-custom-app-review?lang=zh-CN)
- [云文档概述](https://open.feishu.cn/document/server-docs/docs/docs-overview?lang=zh-CN)
- [云文档常见问题（应用身份访问与添加应用协作者）](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/docs-faq)
- [知识库概述](https://open.feishu.cn/document/server-docs/docs/wiki-v2/wiki-overview?lang=zh-CN)
- [知识库常见问题（应用/节点授权）](https://open.feishu.cn/document/server-docs/docs/wiki-v2/wiki-qa?lang=zh-CN)
- [获取知识空间节点信息](https://open.feishu.cn/document/server-docs/docs/wiki-v2/space-node/get_node?lang=zh-CN)
- [云文档接口概览（含获取文档纯文本内容）](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/docx-overview)
- [接收消息事件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive)
- [获取会话历史消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list)
- [获取群信息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat/get)
- [获取群成员列表](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-members/get)
- [获取机器人信息](https://open.feishu.cn/document/ukTMukTMukTM/uAjMxEjLwITMx4CMyETM)
- [回复消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/reply)
- [机器人支持外部群和外部用户单聊](https://open.feishu.cn/document/develop-robots/add-bot-to-external-group?lang=zh-CN)

`larksuite/cli`：

- [larksuite/cli 官方仓库](https://github.com/larksuite/cli)
- [@larksuite/cli（npm）](https://www.npmjs.com/package/@larksuite/cli)
- [docs +fetch 参考（官方仓库）](https://github.com/larksuite/cli/blob/main/skills/lark-doc/references/lark-doc-fetch.md)
- [飞书 CLI 说明与 DPoP 策略（官方仓库）](https://github.com/larksuite/cli/blob/main/README.zh.md)
