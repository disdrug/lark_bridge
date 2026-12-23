# 飞书 Bridge 速查 · 0.1.2

## 飞书后台

1. [开发者后台](https://open.feishu.cn/app) → 企业自建应用 → 开启“机器人”。首次绑定前把可用范围只设为本人。
2. 权限管理 → 批量导入以下 5 项应用身份权限，用于接收私聊、发送、下载、上传和流式卡片。菜单响应动作“发送文字消息”不增加权限。

```json
{"scopes":{"tenant":[
  "im:message.p2p_msg:readonly",
  "im:message:send_as_bot",
  "im:message:readonly",
  "im:resource",
  "cardkit:card:write"
],"user":[]}}
```

3. **先启动本地 Bridge**，再到“事件与回调 → 事件配置”保存“使用长连接接收事件”，添加 `im.message.receive_v1`。需要点击 `/sessions` 卡片按钮时，另在长连接中添加“卡片回传交互 `card.action.trigger`”。
4. 机器人 → 机器人自定义菜单 → **可切换菜单**。菜单名称直接填“新建会话”“切换会话”，响应动作选“发送文字消息”，无需另外填写发送内容；Bridge 分别按 `/new`、`/sessions` 处理。不占输入框上方空间，不需要旧事件 `application.bot.menu_v6`。
5. 创建应用版本、完成管理员审核并发布，在目标客户端确认菜单、事件和权限已生效。卡片按钮不可用时，先核对 `card.action.trigger` 是否订阅并发布。

## 安装与绑定

- 用户分发采用 Node、SDK 和生产依赖随包的 ZIP/PKG，不携带 Copilot CLI。已有可用系统 `copilot` 直接复用，缺少时唯一安装命令为 `npm install -g @github/copilot`（需要本机已有 npm，登录按提示另行完成）。请从 [v0.1.2 预发布页](https://github.com/disdrug/lark_bridge/releases/tag/v0.1.2) 获取列出资产；若尚未列出，使用源码安装。入口、校验和升级方式见 [离线安装与分发](offline-install.md)；缺少 `src/config.js` 的早期候选包不可使用。
- 使用源码仓库联调时可在仓库执行 `./scripts/install-mac.sh`，先检查 Copilot 登录，再按提示填 App ID、隐藏输入的 App Secret 和工作区。智能体代开终端可加 `--terminal`。
- 新装不填写本人 `open_id`。可用范围先设为本人，安装完成后由本人发送第一条有效私聊，发送者自动绑定并立即持久化。旧配置中的单值 `allowedOpenIds` 继续沿用。
- 安装后随登录启动。关闭终端不影响运行，睡眠或注销期间不可用。

## 常用命令与行为

```bash
./scripts/status-mac.sh                                      # 查状态
launchctl kickstart "gui/$(id -u)/com.larkbridge.mac"        # 启动已注册服务
launchctl kickstart -k "gui/$(id -u)/com.larkbridge.mac"     # 重启
launchctl bootout "gui/$(id -u)/com.larkbridge.mac"          # 停止并卸载本次登录服务
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.larkbridge.mac.plist"
```

- 普通对话直接发文字、图片或普通文件，不需要 `@`。
- 模型由本机 Copilot CLI 决定，Bridge 不固定型号：新建会话沿用 CLI、账号与当前配置解析出的默认模型（可能为 `auto` 或具体型号），恢复已有会话沿用会话保存的模型选择；LarkBridge `config.json` 不提供模型配置。
- `/new` 或纯文字“新建会话”新建会话，同时后台总结旧会话并更新 config 旁的用户记忆，最多 50 条，分为偏好、身份和习惯。身份仅来自用户主动说明的稳定角色、背景或身份，随后预连接新会话。总结失败不影响新会话。
- `/sessions` 或纯文字“切换会话”按需发送单张卡片，可翻页、查看记录并继续。只显示本次桥接进程、当前绑定用户、当前工作区的会话，重启后列表清空。
- 入站附件保存到 `<workspace>/lark_file/msg-<随机>/<原文件名>`。当前不使用 Range，单文件必须小于 `100,000,000` 字节。旧 `inbox` 不迁移。
- 回传文件直接用自然语言说明，可在一轮中回传多个本机常规文件。单文件必须非空且不超过 `30,000,000` 字节。`/send` 用户命令已取消。
- 每轮有可靠 SDK 用量时，最终回复末尾自动显示 `本消息花费 <数值> credit`。无可靠数据时不估算。

## 排障

- `unauthorized`：确认发送者是当前绑定用户，且消息在本人单聊中。不要输出完整 `open_id`。
- 普通消息正常但卡片按钮无反应：核对 `card.action.trigger` 是否加入长连接订阅，并创建版本发布。
- 旧悬浮菜单无反应：本版不再使用 `application.bot.menu_v6`，改为可切换菜单的“发送文字消息”响应动作。旧链路证据见 [旧菜单按钮链路诊断](button-diagnosis.md)。
- 附件未保存：确认入站文件小于 `100,000,000` 字节、应用具备资源权限且本地磁盘正常。当前下载不带 Range。
- 文件未回传：确认文件存在、可读、为普通文件、非空且不超过 `30,000,000` 字节，并确认回传发生在当前绑定用户的有效轮次。
- 配置在 `~/Library/Application Support/LarkBridgeMac/config.json`，改后重启 LaunchAgent。不要把配置内容发到聊天或工单。
