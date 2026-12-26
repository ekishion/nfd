# 配置与管理手册

环境变量只保留凭据、路由、构建开关与监听配置；审查、频控、提示等运行时调优项全部在 `/panel` 面板调整，存 KV 热生效。标注「按需打包」的变量同时控制构建裁剪，机制见[部署指南](deployment.md#按需打包构建裁剪机制)。

## 环境变量

### 基础配置（必填）

| 变量名 | 说明 |
| :--- | :--- |
| `ENV_BOT_TOKEN` | Telegram Bot Token，从 @BotFather 获取 |
| `ENV_BOT_SECRET` | Webhook 请求认证密钥（建议 UUID） |
| `ENV_ADMIN_UID` | 管理员的 Telegram 纯数字用户 ID |

> 三项均为敏感凭据，存 Cloudflare 加密密钥（控制台 -> 变量和机密 -> 加密保存），不要配置到 GitHub。

### 转发与告警去向

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ENV_FORWARD_CHAT_ID` | `ENV_ADMIN_UID` | 留言转达目标（管理员私聊或 `-100` 开头的私密超级群） |
| `ENV_FORWARD_THREAD_ID` | - | 留言投递的固定话题 ID |
| `ENV_ALERT_CHAT_ID` | `ENV_FORWARD_CHAT_ID` | 拦截告警接收会话（可独立配置报警群/频道） |
| `ENV_ALERT_THREAD_ID` | - | 告警投递的话题 ID |
| `ENV_ENABLE_FORUM_TOPICS` | `false`（按需打包） | 论坛群内自动为每位新客人创建专属话题 |

### 监听来源

| 变量名 | 说明 |
| :--- | :--- |
| `ENV_LISTEN_CHAT_IDS` | 逗号分隔的群聊/频道白名单，成员发言按发送者身份转达，白名单外的群自动退出。配置见[场景四](#场景四监听群聊频道把群频道作为留言来源) |

### 时区

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ENV_TIMEZONE` | `Asia/Shanghai` | 拦截快照等时间展示时区（IANA 名称） |

## 运行时配置（面板管理）

以下调优项没有环境变量，统一在 `/panel` 面板调整，写入 KV `runtime-settings` 热生效。**部署升级不会丢调优**：每次部署基于构建版本号做一次自动刷新，只清除已废弃的配置键与遗留的无过期冷却记录，调优配置、消息映射、关键词规则与静音名单全部保留。面板按「访客门槛 / 内容审查 / 转发通知 / 频控安全」四区组织。

| 配置项 | 默认值 | 面板位置 | 可选值 |
| :--- | :--- | :--- | :--- |
| 要求用户名（`req_username`） | 关闭 | 访客门槛 | 开 / 关 |
| 要求头像（`req_photo`） | 关闭 | 访客门槛 | 开 / 关 |
| 要求简介（`req_bio`） | 关闭 | 访客门槛 | 开 / 关 |
| 简介外链拦截（`block_bio_links`） | 关闭 | 访客门槛 | 开 / 关 |
| 简介审查（`screen_bio`） | 开启 | 内容审查 | 开 / 关 |
| 昵称审查（`screen_nickname`） | 开启 | 内容审查 | 开 / 关 |
| 自动拉黑（`auto_block`） | 开启 | 内容审查 | 开 / 关 |
| 拉黑阈值（`violation_limit`） | 3 次 | 内容审查 | 1 / 2 / 3 / 5 次 |
| 违规计数窗口（`keyword_violation_ttl_seconds`） | 1 天 | 内容审查 | 1 小时 / 1 天 / 3 天 / 7 天 |
| 敏感词通报管理（`notice_admin`） | 开启 | 内容审查 | 开 / 关 |
| 敏感词提示客人（`notice_user`） | 开启 | 内容审查 | 开 / 关 |
| 短时消息聚合（`aggregate_messages`） | 开启 | 转发通知 | 开 / 关 |
| 聚合窗口（`aggregate_window_seconds`） | 30 秒 | 转发通知 | 5 / 10 / 15 / 30 秒 |
| 自动删除客人提示（`auto_delete_notice`） | 开启 | 转发通知 | 开 / 关 |
| 留言回执冷却（`user_ack_cooldown_ms`） | 30 秒 | 转发通知 | 10 / 30 / 60 / 120 秒 |
| 防刷频控（`flood_protect`） | 开启 | 频控安全 | 开 / 关 |
| 频控条数（`flood_limit`） | 5 条 | 频控安全 | 3 / 5 / 8 / 10 条 |
| 频控窗口（`flood_window_seconds`） | 10 秒 | 频控安全 | 5 / 10 / 15 / 30 秒 |
| 频控静音时长（`flood_mute_seconds`） | 60 秒 | 频控安全 | 30 / 60 / 120 / 300 秒 |
| 拦截提示冷却（`command_warning_cooldown_ms`） | 60 秒 | 频控安全 | 30 / 60 / 120 / 300 秒 |
| 危险文件拦截（`block_executables`） | 开启 | 频控安全 | 开 / 关 |

> **短时消息聚合**：开启后，同一客人在窗口内的连续消息会合并为一批：只发一次抬头与送达回执，消息逐条转达；面板可关闭或调整窗口。受 Worker 单次请求时长限制，30 秒档内联最多等待约 25 秒，遗留批次由定时触发器（若配置）兜底。
>
> **自动删除客人提示**：开启后，机器人发给客人的冷却提示（送达回执、关键词拦截、拉黑/频控/访客门槛/危险文件/误触指令提示）会在客人下一次发言时自动删除；`/start` 欢迎语与管理侧消息不受影响。

> **迁移提示**：上述配置项没有环境变量，旧版本的环境变量（如 `ENV_REQUIRE_USERNAME`）不再生效。首次部署新版时会一次性清理废弃配置与已下线功能遗留的 KV 键（含冷却记录，冷却会重置），此后正常运行的键均自带过期时间自动回收。

## 场景配置

### 场景一：将所有留言转发到一个私密群组

1. 新建私密群，拉入 Bot 并设为管理员。
2. 获取群 ID（`-100xxxxxxxxxx`）：可将任意消息转发给 `@userinfobot` 查看。
3. 配置 `ENV_FORWARD_CHAT_ID = -100xxxxxxxxxx`，群内回复消息即回信给客人。

### 场景二：对话群与拦截报警分流

1. 另建一个报警群/频道。
2. 配置 `ENV_FORWARD_CHAT_ID = 客服群ID`、`ENV_ALERT_CHAT_ID = -100999999999`。
3. 正常留言进客服群，敏感词拦截与危险文件记录进报警群。

### 场景三：论坛群多话题路由

1. 群开启 Topics，Bot 设为管理员并勾选 Manage Topics。
2. 配置 `ENV_FORWARD_CHAT_ID = 论坛群ID`、`ENV_ENABLE_FORUM_TOPICS = true`（可选 `ENV_ALERT_THREAD_ID` 指定告警话题）。
3. 新客人自动获得专属话题，客服在话题内发言即回传给该客人。

### 场景四：监听群聊/频道（把群/频道作为留言来源）

1. 拉入 Bot：群聊需 @BotFather 执行 `/setprivacy` → Disable，或将 Bot 设为群管理员；频道需 Bot 为管理员。
2. 配置 `ENV_LISTEN_CHAT_IDS = -100xxxxxxxxxx,-100yyyyyyyyyy`。
3. 成员发言按发送者身份转达，黑名单、频控均按发送者生效，回执与提示发回来源群。

注意：

- 管理员在监听群的发言不转达，监听群内指令被忽略，管理操作走转发群或私聊；
- 不要把 `ENV_FORWARD_CHAT_ID` / `ENV_ALERT_CHAT_ID` 填入监听白名单，同一会话以管理台身份优先；
- 拉黑只作用于发送者本人；白名单外的群仍自动退出（日志关键字 `auto-leave-unauthorized-chat`）。

## 关键词规则

- 普通文本：不分大小写子串匹配，如 `代充`、`换汇`、`收u`
- 正则：`/pattern/flags` 格式，如匹配 TG 群链接 `/t\.me\/(?:joinchat|\+[a-zA-Z0-9_-]+)/i`、匹配引流联系方式 `/(?:vx|微信|v信)\s*[:：号]?\s*[a-zA-Z0-9_-]{5,}/i`
- 匹配前先做反混淆清洗：去零宽字符、全角转半角、压缩空白；规则上限 200 字符
- 规则通过 `/addkeyword`、`/delkeyword` 直接管理（存 KV）
- 拦截通报消息带「查看原文」「放行转达」按钮：快照保留 7 天，可查看被拦留言原文；确认误拦时点放行转达即可补发到转发会话

## 数据文件

- `data/startMessage.md`：`/start` 欢迎文案，支持 `{username}` 占位符

> 项目不再内置关键词/诈骗名单数据库：关键词规则请用 `/addkeyword` 自行添加，屏蔽客人请用 `/block`。

## 管理员指令

| 指令 | 格式 | 说明 |
| :--- | :--- | :--- |
| `/help` | `/help` | 查看管理手册 |
| `/panel` | `/panel` 或 `/config` | 打开交互式控制面板（多页切换） |
| `/block` | `/block` 或 `/block UID` | 将指定用户加入黑名单 |
| `/unblock` | `/unblock` 或 `/unblock UID` | 将指定用户从黑名单移出 |
| `/checkblock` | `/checkblock` 或 `/checkblock UID` | 查询指定用户的黑名单状态 |
| `/keywords` | `/keywords` | 查看当前生效的关键词与正则表达式列表 |
| `/addkeyword` | `/addkeyword 词` 或 `/addkeyword /正则/i` | 新增拦截规则（即时生效，含语法检查） |
| `/delkeyword` | `/delkeyword 规则` | 删除拦截规则 |
