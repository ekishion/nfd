# 配置与管理手册

本文档按类别说明全部环境变量，并覆盖群聊转发、监听模式、命令菜单、控制面板、审查规则、数据文件与管理指令的使用方式。

---

## 环境变量

变量按用途分为九类，除「基础配置」外均为可选。标注「按需打包」的变量同时控制构建裁剪，机制说明见[部署指南](deployment.md#按需打包构建裁剪机制)。

### 基础配置（必填）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ENV_BOT_TOKEN` | - | Telegram Bot Token，从 @BotFather 获取 |
| `ENV_BOT_SECRET` | - | Webhook 请求认证密钥（建议使用 UUID） |
| `ENV_ADMIN_UID` | - | 管理员的 Telegram 纯数字用户 ID |

> 这三个变量属于敏感凭据，存放在 **Cloudflare Worker 的加密密钥**中（控制台 -> 变量和机密 -> 加密保存），不要配置到 GitHub——GitHub 侧只放部署凭据与非敏感文本变量，存放策略见[部署指南](deployment.md#1-准备凭据并配置-github)。

### 留言转发与告警（去向）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ENV_FORWARD_CHAT_ID` | `ENV_ADMIN_UID` | 客人留言转达的目标会话 ID（管理员私聊或 `-100` 开头的私密超级群 ID） |
| `ENV_FORWARD_THREAD_ID` | - | 留言投递的固定话题 ID（`message_thread_id`） |
| `ENV_ALERT_CHAT_ID` | `ENV_FORWARD_CHAT_ID` | 拦截告警通知的接收会话 ID（可独立配置为专用报警群或频道） |
| `ENV_ALERT_THREAD_ID` | - | 拦截告警通知投递的话题 ID（例如群内的拦截通知专属话题） |
| `ENV_ENABLE_FORUM_TOPICS` | `false`（按需打包） | 设为 `true` 时，在论坛超级群内自动为每位新客人创建专属独立话题 |
| `ENV_FORWARD_DELAY_SECONDS` | `0`（别名 `ENV_FORWARD_DELAY`） | 转发缓冲延迟秒数，汇总该时间段内的连续消息统一审查后一起转发；设为 `0` 为即时转发。Worker 单次请求最长存活约 30 秒，内联等待上限为 25 秒，建议同时在 `wrangler.jsonc` 启用每分钟的 `triggers.crons` 定时兜底补发遗留批次 |

### 监听模式（来源）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ENV_LISTEN_CHAT_IDS` | - | 逗号分隔的群聊/频道 ID 白名单。机器人把白名单会话内成员的发言当作客人留言转达，未列入白名单的群组仍会被自动退出。配置步骤见[场景四](#场景四监听群聊频道把群频道作为留言来源) |

### 留言审查与防护

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ENV_REQUIRE_USERNAME` | `false` | 设为 `true` 时拦截未设置 Telegram 用户名（`@username`）的客人留言 |
| `ENV_REQUIRE_PHOTO` | `false` | 设为 `true` 时拦截未设置个人头像的客人留言（别名 `ENV_REQUIRE_AVATAR`） |
| `ENV_ENABLE_FLOOD_PROTECTION` | `true` | 防刷屏频控：统计窗口内超过条数上限自动静音，阈值可用下方三个变量调整 |
| `ENV_FLOOD_LIMIT` | `5` | 频控窗口内允许的最大消息条数 |
| `ENV_FLOOD_WINDOW_SECONDS` | `10` | 频控统计窗口（秒） |
| `ENV_FLOOD_MUTE_SECONDS` | `60` | 触发频控后的静音时长（秒） |
| `ENV_BLOCK_EXECUTABLES` | `true` | 拦截 `.exe`、`.apk`、`.bat` 等危险可执行附件 |
| `ENV_ENABLE_FRAUD_CHECK` | `true`（默认开启，可关闭） | 诈骗库检测开关。显式设为 `false`/`0`/`off`/`no` 时关闭：运行期跳过检测，构建期该功能模块不参与打包 |

### 关键词拦截

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ENV_SCREEN_NICKNAME` | `true` | 是否对客人的个人昵称（名、姓）与用户名（`@username`）执行敏感词审查 |
| `ENV_KEYWORD_NOTICE_TO_ADMIN` | `true` | 触发关键词拦截时，是否向管理员/报警群发送拦截通报 |
| `ENV_KEYWORD_NOTICE_TO_USER` | `true` | 触发关键词拦截时，是否向客人回复提示信息 |
| `ENV_AUTO_BLOCK_KEYWORD_VIOLATORS` | `true` | 客人多次触发关键词后是否自动加入黑名单 |
| `ENV_KEYWORD_VIOLATION_LIMIT` | `3` | 自动拉黑前的关键词违规次数上限 |
| `ENV_KEYWORD_VIOLATION_TTL_SECONDS` | `86400` | 关键词违规计数的统计有效时间窗口（秒） |

### 客人提示与回执

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ENV_AWAY_MODE` | `false` | 离开模式（向留言客人自动回复离线说明） |
| `ENV_AWAY_MESSAGE` | `人偶现在外出中，稍后会尽快回复您的留言喵。` | 离开模式的自动回复文案 |
| `ENV_TIMEZONE` | `Asia/Shanghai` | 今日统计与时间展示的时区（支持 IANA 标准时区，如 `Asia/Shanghai`、`UTC` 等） |
| `ENV_ENABLE_NOTIFICATION` | `true` | 是否向客人发送定期安全交易提醒 |
| `ENV_USER_ACK_COOLDOWN_MS` | `30000` | 留言转达后向客人发送回执的冷却时间（毫秒） |
| `ENV_COMMAND_WARNING_COOLDOWN_MS` | `60000` | 客人误触管理指令或被拦截提示的冷却时间（毫秒） |

### 命令菜单（按需打包）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ENV_BOT_COMMANDS` | - | 自定义 Bot 命令菜单（`setMyCommands`），支持 JSON 数组或 `panel:控制面板,stats:统计数据` 简写格式。未配置时不注册任何命令菜单。写法见[自定义命令菜单](#自定义命令菜单) |

### 外部推送（按需打包）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ENV_PUSHDEER_KEY` | - | PushDeer 客户端 PushKey（支持逗号分隔多个 Key） |
| `ENV_PUSHDEER_URL` | - | 自建 PushDeer 服务的完整 API 端点地址，缺省使用官方云端 |
| `ENV_SERVERCHAN_KEY` | - | Server酱（Turbo版）SendKey 微信推送密钥 |
| `ENV_NOTIFY_CHANNELS_ON_ALERT_ONLY` | `false` | 设为 `true` 时仅在触发安全拦截报警时外发推送，正常留言不外发。接入步骤见[外部推送配置手册](notifications.md) |

> 推送密钥（`ENV_PUSHDEER_KEY` / `ENV_SERVERCHAN_KEY`）也可以只存 Cloudflare 加密密钥：此时在 GitHub Variables 把对应的 `ENV_ENABLE_PUSHDEER` / `ENV_ENABLE_SERVERCHAN` 设为 `true`，让通道参与构建裁剪。

### 文案与远程数据源（部分按需打包）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ENV_START_MESSAGE_URL` | - | `/start` 启动文案的远程 URL（MarkdownV2），未配置时使用 `data/startMessage.md` |
| `ENV_NOTIFICATION_URL` | - | 交易安全提醒文案的远程 URL（MarkdownV2），未配置时使用 `data/notification.txt` |
| `ENV_FRAUD_DB_URL` | 项目仓库内置 `data/fraud.db` | 诈骗 UID 名单数据库的远程 URL |
| `ENV_KEYWORD_DB_URL` | 项目仓库内置 `data/keyword.db` | 敏感关键词与正则规则的远程 URL，`/synckeywords` 从这里同步规则 |

---

## 私密群聊与论坛话题（Forum Topics）配置指引

### 场景一：将所有留言转发到一个私密群组
1. 在 Telegram 中新建一个私密群组，并将 Bot 拉入群内，**将 Bot 提升为管理员**（赋予发消息和删除消息权限）。
2. 获取群组 ID（格式为 `-100xxxxxxxxxx`）：
   - 可将任意消息转发给 `@userinfobot` 或 `@username_to_id_bot` 查看 Chat ID。
3. 在 Cloudflare Worker 环境变量中配置：
   - `ENV_FORWARD_CHAT_ID` = `-100xxxxxxxxxx`
4. 部署后，客人的留言将直接推送到该群中，群内成员回复消息即可与客人沟通。

### 场景二：对话群与拦截报警独立分流（告警分离）
如果希望群聊或私聊不被敏感词拦截或防刷日志刷屏：
1. 额外新建一个拦截日志频道或群组（获取其 ID，例如 `-100999999999`）。
2. 在环境变量中配置：
   - `ENV_FORWARD_CHAT_ID` = `客服群ID`
   - `ENV_ALERT_CHAT_ID` = `-100999999999`
3. 此时所有正常留言会进入客服群，而所有敏感词拦截、诈骗报警、危险文件拦截记录均会推送到独立报警群。

### 场景三：论坛群组多话题路由（每位客人独立 Topic）
1. 在 Telegram 群组设置中开启 Topics（论坛主题）功能。
2. 将 Bot 设为管理员，并确保勾选 Manage Topics（管理主题）权限。
3. 在环境变量中配置：
   - `ENV_FORWARD_CHAT_ID` = `论坛群ID`
   - `ENV_ENABLE_FORUM_TOPICS` = `true`
   - `ENV_ALERT_THREAD_ID` = `群内拦截通知话题的ID（可选）`
4. 运行逻辑：
   - 新客人首次发信时，Bot 会自动在群中创建专属话题（如 `张三 (123456)`）；
   - 该客人的后续消息均会进入该专属话题；
   - 客服团队在对应话题内直接发言，无需引用消息，Bot 自动回传给该客人。

### 场景四：监听群聊/频道（把群/频道作为留言来源）

默认情况下，Bot 只把私聊当作留言入口，拉入任何陌生群组/频道都会自动退出。如果希望机器人**驻留**在某个群聊或频道中，把成员的发言转达给管理人（例如意见反馈群、频道留言监控），可配置监听白名单：

1. 将 Bot 拉入目标群组/频道：
   - **群聊**：需要在 @BotFather 中对该 Bot 执行 `/setprivacy` → **Disable**，否则 Bot 默认只能收到指令、回复与提及，收不到普通群消息；或者将 Bot 设为群管理员（管理员可收到全部消息）。
   - **频道**：Bot 必须是频道管理员。
2. 获取会话 ID（格式为 `-100xxxxxxxxxx`），在环境变量中配置（多个用英文逗号分隔）：
   - `ENV_LISTEN_CHAT_IDS` = `-100xxxxxxxxxx,-100yyyyyyyyyy`
3. 运行逻辑：
   - 白名单会话内成员的发言会按**发送者身份**转达给管理人（黑名单、防刷屏、关键词违规、客人画像均按发送者生效，不会误伤整个群）；
   - 转达卡片会附带头像昵称与「来源会话」信息；配置 `ENV_ENABLE_FORUM_TOPICS` 时，每位发送者在论坛群中获得独立话题；
   - 管理人回复转达的留言即回信给该发送者（频道来源的留言则回发到频道内）；
   - Bot 的各种提示（留言回执、频控提醒等）直接发回来源群内，对群成员可见。

注意事项：
- **管理员本人在监听群内的发言不会被转达**，监听群内的指令（如 `/panel`）也会被忽略，管理操作请通过 `ENV_FORWARD_CHAT_ID` 管理台或私聊进行；
- 请勿把 `ENV_FORWARD_CHAT_ID` / `ENV_ALERT_CHAT_ID` 同时填入监听白名单，同一会话以管理台身份优先；
- 群聊内触发关键词违规自动拉黑的是**发送者本人**，不会影响其他成员；
- 不在白名单内的群组/频道仍会被自动退出（可在 Worker 日志中检索 `auto-leave-unauthorized-chat`）。

---

## 自定义命令菜单

Bot 的命令菜单（聊天框输入 `/` 时展示的指令列表）由 `ENV_BOT_COMMANDS` 驱动，支持两种写法（任选其一）：

**简写格式**（指令:描述，逗号分隔）：
```text
ENV_BOT_COMMANDS=panel:控制面板,stats:统计数据,user:客人画像,tag:客人备注,block:拉黑用户
```

**JSON 数组格式**（描述含逗号等特殊字符时推荐）：
```text
ENV_BOT_COMMANDS=[{"command":"panel","description":"控制面板"},{"command":"stats","description":"统计数据"}]
```

规则与注意事项：
- 指令名会自动去前导 `/` 并转为小写，仅允许字母、数字、下划线（1-32 位），不符合规则的条目会被忽略；
- **未配置 `ENV_BOT_COMMANDS` 时不会注册任何命令菜单**，且该功能模块不参与打包（见[按需打包机制](deployment.md#按需打包构建裁剪机制)）；
- 使用 GitHub Actions 部署时，需将该变量配置为仓库 Variables 才会参与构建裁剪；
- 菜单仅是快捷入口，配置菜单并不会新增指令能力，实际管理指令以[管理员指令总览](#管理员指令总览)为准。

---

## 动态控制面板（/panel）

管理员在 Telegram 中直接向 Bot 发送 `/panel`（或 `/config`），即可打开内联控制面板。

在控制面板中点击按钮修改的配置，会自动保存在 KV `runtime-settings` 中并热生效，其优先级高于环境变量初始值。

### 页面 1：拦截审查设置
- **要求用户名**：切换无用户名拦截开关
- **要求头像**：切换无头像拦截开关
- **昵称审查**：切换客人昵称与用户名敏感词审查开关
- **自动拉黑**：切换敏感词违规自动拉黑开关
- **阈值调节**：在 1次 / 2次 / 3次 / 5次 之间轮播调节拉黑阈值
- **同步规则库**：一键从远程数据库同步敏感词与正则规则

### 页面 2：转发与通知设置
- **转发延迟**：在 关闭(0s) / 3s / 5s / 10s / 15s 之间轮播调节缓冲时间
- **通报管理**：切换敏感词拦截是否向管理员通报
- **提示客人**：切换敏感词拦截是否向客人发送提醒
- **交易提醒**：切换定期交易安全提醒开关
- **外部推送过滤**：在 仅告警 / 全部外发 之间轮播切换（仅在配置了外部推送渠道时展示）

### 页面 3：防护与离开设置
- **防刷频控**：切换短时防刷屏频控开关
- **频控条数**：在 3条 / 5条 / 8条 / 10条 之间轮播调节触发频控条数上限
- **静音时长**：在 30s / 60s / 120s / 300s 之间轮播调节频控静音时长
- **危险文件**：切换危险安装包与可执行文件（`.apk`、`.exe`、`.bat`）拦截开关
- **离开模式**：快速切换离开自动应答模式

### 底部常驻操作栏
- **今日统计**：点击立即弹窗展示今日留言数、回复数、敏感词拦截数、自动拉黑数与静音名单拦截统计
- **刷新**：刷新当前面板显示数据
- **关闭**：一键关闭并销毁控制面板消息

---

## 客人画像与备注标签

- **查看画像**：回复客人留言发送 `/user`，或直接输入 `/user 用户ID`，可查看客人的首访时间、累计留言数、违规历史与备注名。卡片底部附带「复制客人 UID」按钮（Bot API 7.11+ CopyTextButton），点击即可一键复制纯数字 ID 到剪贴板。
- **设置备注**：回复客人留言发送 `/tag 备注名`，或发送 `/tag 用户ID 备注名` 为客人添加标签。后续该客人留言时，通知卡片会自动显示备注名（`客人: 张三 [备注名] (123456)`）。输入 `/tag clear` 可清除备注。
- **一键复制 UID**：转达卡片与画像卡片均提供「复制客人 UID」内联按钮，无需手动长按复制或翻找。

---

## 快捷短语与离开模式

- **添加快捷短语**：`/addquick 价格 云服务器每月10U，年付8折优惠`
- **使用快捷短语**：回复客人留言发送 `/quick 价格`（或 `/q 价格`），一键发送给客人。
- **查看短语列表**：`/quicks`
- **删除快捷短语**：`/delquick 价格`
- **开启离开模式**：`/away 外出吃饭中，预计1小时后回复喵`（客人首次留言时会自动收到该说明）
- **关闭离开模式**：`/back`

---

## 关键词与正则表达式审查规则

审查引擎支持普通字符串与正则表达式两种规则，并在匹配前执行反混淆清洗（去除零宽字符、全角转半角、多余空白压缩）。

### 1. 普通文本规则
非 `/` 包裹的字符，执行不区分大小写的子串匹配。
- 示例：`代充`、`换汇`、`收u`

### 2. 正则表达式规则
采用 `/pattern/flags` 格式书写，支持标准 JavaScript 正则语法。
- 匹配微信联系方式引流：`/(?:加|联系|咨询)?\s*(?:vx|微信|v信)\s*[:：号]?\s*[a-zA-Z0-9_-]{5,}/i`
- 匹配 Telegram 群组/频道私有链接：`/t\.me\/(?:joinchat|\+[a-zA-Z0-9_-]+)/i`
- 匹配手机号引流：`/(?:电话|手机|联系)?\s*1[3-9]\d{9}/i`

---

## 数据文件维护

项目中的 `data/` 目录包含预设的数据与文案文件：

1. **`data/fraud.db`**
   - 诈骗 UID 列表，每行一个 Telegram 数字 UID。
   - 收到对应 UID 留言时，Bot 会自动向管理员发出诈骗库命中报警。

2. **`data/keyword.db`**
   - 敏感关键词与正则屏蔽列表，每行一个词或一条正则。
   - 管理员发送 `/synckeywords` 可将此文件中的规则同步合并至 KV。

3. **`data/startMessage.md`**
   - 默认的 `/start` 启动欢迎文案，支持 `{username}` 占位符。

4. **`data/notification.txt`**
   - 默认的定期交易安全提醒文案。

---

## 多渠道推送配置

系统支持将客人留言与安全告警同步推送至手机与微信（PushDeer / Server酱）。

详细配置指南请参阅 [外部推送配置手册](notifications.md)。

---

## 管理员指令总览

| 指令 | 格式 | 说明 |
| :--- | :--- | :--- |
| `/panel` | `/panel` | 打开交互式图形控制面板（支持3页切换） |
| `/stats` | `/stats` | 查看今日消息数、回复数与各项拦截统计 |
| `/clearkv` / `/cleankv` | `/clearkv [cache\|stats\|profiles\|maps\|all]` | 清理远程 KV 数据库记录（临时缓存、运行统计、访客画像、消息映射或清空全部） |
| `/user` | `/user` 或 `/user UID` | 查看客人画像、留言数、违规记录与备注 |
| `/tag` | `/tag 备注` 或 `/tag UID 备注` | 为客人添加身份备注标签（`/tag clear` 清除） |
| `/quick` / `/q` | `/quick 标签` | 使用快捷短语一键回复客人 |
| `/quicks` | `/quicks` | 查看已保存的全部快捷短语标签 |
| `/addquick` | `/addquick 标签 内容` | 新增或更新快捷短语 |
| `/delquick` | `/delquick 标签` | 删除指定快捷短语 |
| `/away` | `/away [离线文案]` | 开启离开模式与自动应答 |
| `/back` | `/back` | 关闭离开模式，恢复正常在线 |
| `/block` | `/block` 或 `/block UID` | 将指定用户加入黑名单（支持回复消息或直接输入数字 UID） |
| `/unblock` | `/unblock` 或 `/unblock UID` | 将指定用户从黑名单移出 |
| `/checkblock`| `/checkblock` 或 `/checkblock UID` | 查询指定用户的黑名单状态 |
| `/keywords` | `/keywords` | 查看当前生效的关键词与正则表达式列表 |
| `/addkeyword` | `/addkeyword 词` 或 `/addkeyword /正则/i` | 手动新增拦截规则（即时生效，含语法检查） |
| `/delkeyword` | `/delkeyword 规则` | 手动删除拦截规则 |
| `/synckeywords`| `/synckeywords` | 从远程 `keyword.db` 重新同步关键词到 KV |
