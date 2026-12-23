# Copilot CLI / SDK 会话能力核对

本文供 LarkBridge 维护者评估「会话列表、历史预览、切回会话、分叉」时使用。结论基于当前仓库锁定的 SDK、已安装 CLI 的静态契约和官方文档；本轮没有启动模型推理，也没有读取任何用户会话内容。

## 结论摘要

- 项目实际依赖为 `@microsoft/copilot-sdk@2.0.16`，锁文件与 `package.json` 一致；该包在 `dist/cliVersion.js` 中固定配套 CLI `1.0.129`，平台原生运行时包也是 `2.0.16`。
- 本机已安装的 `copilot` 也是 `1.0.129`。
- **可以在不 `resumeSession()` 的情况下读取本地会话历史。** SDK 2.0.16 提供服务端 RPC `client.rpc.sessions.readPersistedEvents(...)`，契约明确说明它在不创建、不恢复、不激活会话的前提下读取持久化事件日志。
- 同名历史读取能力不属于 CLI 的非交互子命令。`copilot sessions list` 只能列元数据；交互式会话选择器也不能作为桥接 API。
- 因此，在「列出会话 + 预览历史 + 按明确 ID 恢复」这组产品目标下，应优先调用项目已有 SDK，不新增对 CLI 文本输出或 `~/.copilot` 私有文件的依赖。
- `sessions.readPersistedEvents`、`sessions.list`、`sessions.fork` 在 SDK 类型中均标为实验性（`@experimental`）。功能应做运行时兼容探测并失败关闭，且固定 SDK/运行时版本后补集成测试。

## 依赖与实测边界

静态核对结果：

| 项目 | 结果 |
| --- | --- |
| `package.json` / `package-lock.json` | `@microsoft/copilot-sdk` 精确版本 `2.0.16` |
| SDK 内固定 CLI 版本 | `1.0.129`（`node_modules/@microsoft/copilot-sdk/dist/cliVersion.js`） |
| SDK 平台运行时 | `@microsoft/copilot-sdk-*` `2.0.16` |
| 本机 `copilot --version` | `GitHub Copilot CLI 1.0.129` |
| `copilot sessions list --help` | 支持 `--local` / `--remote`、`--cwd`、`--repo`、`--json`、`--limit 1..100` |
| `copilot --help` | 支持 `--resume`、`--continue`、`--session-id`、`-p` 与 `--output-format json` |

重要限制：LarkBridge 当前通过 `makeRuntimeConnection({ path: copilotPath, ... })` 使用外部 CLI 路径，而不是默认的 SDK 内置运行时。因此：

- 使用 SDK 内置运行时时，SDK `2.0.16` 配套的是 `1.0.129`，RPC 契约与实现一致。
- 使用外部 `copilotPath` 时，仍须确认目标运行时支持对应 RPC。现有协议版本 4 检查只能证明握手兼容，不能证明所有 `@experimental` RPC 都存在。
- 本轮只做了包内容、类型、RPC 转发代码和 CLI 帮助的静态核对，没有启动运行时，也没有执行真实提示。下方「SDK 可无恢复读历史」是 SDK 契约与实现层面的结论；真机调用、错误码和返回事件序列仍需集成测试确认。

## 能力对比

| 目标 | CLI `1.0.129` | SDK `2.0.16` | 桥接建议 |
| --- | --- | --- | --- |
| 按工作区列出 | `copilot sessions list --json --cwd <abs> --limit N` | `client.listSessions({ workingDirectory })`，或 `client.rpc.sessions.list({ source: 'local', filter: { cwd }, metadataLimit })` | 优先 SDK |
| 列表分页 | 无 offset/cursor；仅取排序后的前 `1..100` 条 | `sessions.list` 返回全部匹配项；`metadataLimit` 只限制前 N 条加载完整元数据，不是结果分页 | 在桥接层按 `(modifiedTime, sessionId)` 做稳定分页 |
| 列表预览 | `sessions list --json` 无首条消息/正文；交互式选择器才可搜首条消息等 | 可先列元数据，再用 `sessions.readPersistedEvents` 按需构造脱敏摘要 | 不要为了预览调用 `resume` |
| 不恢复直接取历史 | 无对应非交互子命令 | **支持**：`client.rpc.sessions.readPersistedEvents({ sessionId, ... })` | 首选 |
| 恢复会话 | `copilot --resume=<id>` / `--session-id <id>` | `client.resumeSession(sessionId, config)` | 用户明确选择后执行 |
| 分叉会话 | 仅交互式 `/fork`；无脚本子命令 | `client.rpc.sessions.fork({ sessionId, toEventId?, name? })` | 首期可不做；需要时走同一串行队列 |
| 非交互 JSON | `-p --output-format json` 输出 JSONL；`-s` 只保留最终响应 | 直接使用会话事件或 RPC 返回值 | 桥接无需解析 CLI JSONL |

## SDK：不恢复读取历史的真实入口

正确入口是服务端 RPC：

```js
const page = await client.rpc.sessions.readPersistedEvents({
  sessionId,
  direction: 'backward',
  max: 50,
  binaryReferences: 'keep',
});
```

契约要点：

- 直接读取本地会话的持久化事件日志，**不创建、不恢复、不激活会话**，不需要先调用 `resumeSession()`。
- 首次读取会固定当前日志代际和字节边界；返回 `events`、`cursor`、`hasMore`、`cursorStatus`。
- `max` 范围为 `1..1000`，默认 `200`。事件受不可拆分记录和约 1 MiB 软预算影响，实际条数可能少于 `max`；分页应依据 `hasMore`，不能依据条数。
- `direction: 'backward'` 先取最新窗口，页内仍按时间正序；`forward` 从最早事件开始。预览「最近进展」用 `backward`，提取首条用户消息可用 `forward`。
- `binaryReferences: 'keep'` 不内联图片、音频等二进制内容，适合预览。桥接不应读取或转发附件内容。
- cursor 是进程内、单次使用、顺序续读的不透明能力；不要持久化、复用或并发读取。快照空闲 5 分钟后过期，每进程最多保留 8 个。
- 如果 cursor 过期，持久化读取返回 `cursorStatus: 'expired'` 和空终止页；它不会切换到另一代日志。出现该状态应重新从第一页读取，而不是把半截结果当作完整历史。

不要混淆另一个接口 `session.eventLog.read`：它挂在已打开的 `CopilotSession` 上，通常需要先创建或恢复会话，不适合「未打开的会话列表预览」。另外，`sessions.readPersistedEvents` 读取的是持久化历史，不包含只在内存中存在、无法重建的临时事件。

## 列表、预览与分页语义

### 元数据列表

SDK 有两条可用路径：

- 高层便捷接口：`client.listSessions(filter)`，过滤字段为 `workingDirectory`、`gitRoot`、`repository`、`branch`，返回 `SessionMetadata[]`。底层发送 `session.list`。
- 生成的服务端 RPC：`client.rpc.sessions.list({ source, filter, metadataLimit })`。`source` 支持 `local`、`remote`、`all`，默认 `local`；本地元数据可含 `sessionId`、名称/摘要、时间、上下文、`clientName`、`lastClientName` 等。

`client.rpc.sessions.list` 没有 offset/cursor/page token。它返回全部匹配项，并按最近修改时间倒序；`metadataLimit` 只决定前 N 条加载完整元数据，剩余项仍会返回基础信息。产品分页应在桥接层完成，例如以 `(modifiedTime, sessionId)` 作为稳定游标，避免使用裸 offset 导致会话更新时跳项。

### 历史预览

CLI 的 `sessions list --json` 虽是单对象 `{"sessions":[...]}`，但没有预览字段；它的 `--limit` 也没有后续页令牌。交互式 `/resume` 选择器的搜索能力不应被桥接依赖。

SDK 方案是：

1. `client.rpc.sessions.list(...)` 取当前工作区候选。
2. 仅对用户当前页或即将展示的候选调用 `sessions.readPersistedEvents`。
3. 在桥接服务端抽取少量 `user.message` / 最终 `assistant.message` 文本，做长度限制和敏感信息脱敏后，才交给飞书展示。
4. 只返回白名单展示字段；不要把原始事件、工具输出、附件、绝对路径或完整会话 ID 默认发送到聊天侧。

会话名称和自动摘要也可能包含用户提示词内容，不能视为天然安全的标题。预览文本同样如此。

### 恢复与切换

显式选择会话后：

1. 串行队列确认当前没有运行中的 turn，或按产品约定拒绝切换。
2. 校验目标 `sessionId` 属于当前允许的本地工作区集合。
3. 调用 `client.resumeSession(sessionId, makeSessionConfig())`。
4. 校验返回的 `session.sessionId === sessionId`，工作区和配置符合预期。
5. 成功后原子更新桥接保存的当前会话记录；恢复失败时不得静默新建会话，也不应破坏旧记录。
6. `makeSessionConfig()` 必须随恢复重新传入工具、权限、目录与策略，不能假设应用回调会自动持久化。

CLI 侧仅作为兼容/排障入口：

- `--resume=<value>` 支持会话 ID、至少 7 位十六进制前缀、任务 ID、精确且不区分大小写的名称；名称/前缀可能产生歧义或误选。
- `--session-id=<id>` 只做精确匹配；如果 ID 不存在且是有效 UUID，它会新建会话。自动化恢复不应使用这种「查不到就新建」语义。
- `--continue` 按仓库/分支/目录/任意最近会话回退，还会跳过其他进程占用的会话，不适合精确的桥接工作区映射。
- 桥接应保存从列表返回的明确 ID，并使用 SDK 精确恢复；若必须走 CLI，优先 `--resume=<id>` 而非 `--continue`。

### 分叉

SDK 支持：

```js
const forked = await client.rpc.sessions.fork({
  sessionId,
  toEventId, // 可选；只复制此事件之前的历史，边界为 exclusive
  name,      // 可选
});
```

它返回新 `sessionId`，不会自动切换现有聊天绑定。建议首期不暴露分叉，或仅在严格串行、无运行中 turn 时允许，并在成功后显式恢复/绑定新 ID。分叉是写操作，不应作为历史预览手段。

## 运行时兼容与失败策略

虽然 SDK 声明并转发了这些 RPC，LarkBridge 当前可配置外部 CLI，不能仅凭 SDK 版本假定远端运行时也支持。建议：

- 优先固定并使用 SDK 配套运行时；若必须使用外部 CLI，增加运行时能力探测。
- 对 `sessions.readPersistedEvents` 的未知方法/不支持错误做显式分类，返回「当前 Copilot 运行时仅支持元数据，不支持历史预览」。
- 不支持时只展示安全元数据列表；**不要退回为预览而恢复每个会话**。
- 不直接读取 `~/.copilot/session-state/<id>/events.jsonl` 或 `session-store.db`。这些文件是内部实现，未加密且可能包含完整工具输出和秘密；跨版本不稳定。
- 默认只用 `source: 'local'`。远程会话涉及账号同步和远端身份，应单独开关并对空/缺失的 `resumeId` 失败关闭。
- 将以下场景纳入集成测试：按工作区过滤、无活跃会话时读历史、只读预览不改变 `modifiedTime/lastClientName`、cursor 续页与过期、恢复失败不新建、切换并发互斥、分叉失败不切换。

## 官方资料

- [GitHub Copilot CLI v1.0.129 发布说明](https://github.com/github/copilot-cli/releases/tag/v1.0.129)：包含 `copilot sessions list` 与本地列表性能更新。
- [GitHub Copilot CLI 编程参考](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference)：说明 `-p`、`--output-format json` 的 JSONL 输出、`--silent` 和退出摘要中的 `--resume=SESSION-ID` 提示。
- [GitHub Copilot CLI 命令参考](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)：命令与选项总览。
- [使用 GitHub Copilot CLI 会话数据](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/chronicle)：说明 `--continue`、`--resume`、选择器、历史与 fork 的用户侧行为。
- [SDK 与 CLI 兼容性](https://docs.github.com/en/copilot/how-tos/copilot-sdk/troubleshooting/compatibility)：列出 SDK 的 `resumeSession()`、`listSessions()`、历史操作与 `server.rpc.sessions.fork()`。
- [关于 GitHub Copilot 会话数据](https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/session-data)：说明本地会话文件、会话库、同步与删除边界。