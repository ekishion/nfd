# NFD

No Fraud / Node Forward Bot

基于 Cloudflare Workers 的 Telegram 转发与反诈管理 Bot：客人私聊或监听群留言，人偶按发送者身份转达给管理人，管理人回复即回信给客人。

## 功能

- 留言转达：延迟缓冲汇总同一客人的连续消息，审查后批量转达；回复转发消息即可回信，支持一键撤回
- 访客门槛：用户名、头像、简介要求与简介外链拦截
- 内容审查：关键词与正则过滤（反零宽/全角混淆，覆盖正文、昵称与简介），多次违规自动拉黑
- 频控与安全：短时防刷频控、危险可执行文件拦截、`fraud.db` 诈骗名单命中报警
- 控制面板（`/panel`）：全部调优项在聊天内一键切换或轮播调节，存 KV 热生效，无需改环境变量
- 论坛话题：为每位客人在论坛群自动创建专属话题，留言与告警支持分流
- 监听模式：把指定群聊/频道设为留言来源，按发送者身份区分客人
- 按需打包：可选模块（命令菜单、论坛话题、远程文案、诈骗库检测）未配置就不进入产物
- 适配 Bot API 7.0+ `forward_origin` 身份溯源、7.11+ `copy_text` 按钮、原生引用回复

## 项目结构

```text
nfd/
├── src/
│   ├── format.js         # 纯函数：文本格式化、命令解析与审查辅助
│   ├── memory-cache.js   # isolate 级内存 TTL 缓存与 update 去重
│   ├── config.js         # 环境变量、运行时默认值与数据文案引入
│   ├── cache.js          # KV 存储与远程数据库拉取
│   ├── telegram.js       # Telegram API 封装（含 429 限流重试）
│   ├── commands.js       # Bot 命令菜单注册（可选功能模块）
│   ├── forum.js          # 论坛话题自动创建（可选功能模块）
│   ├── remote-text.js    # 远程自定义文案（可选功能模块）
│   ├── fraud.js          # 诈骗库检测（可选功能模块）
│   ├── moderation.js     # 黑名单、频控与关键词审查
│   ├── pipeline.js       # 消息延迟缓冲与批量转发逻辑
│   ├── panel.js          # 控制面板渲染与回调处理
│   ├── admin.js          # 管理员指令与操作处理
│   └── index.js          # Worker 入口与 Webhook 路由
├── data/                 # 数据与文案目录
│   ├── fraud.db          # 诈骗 UID 列表
│   ├── keyword.db        # 敏感关键词列表
│   ├── startMessage.md   # /start 欢迎文案模板
│   └── notification.txt  # 交易安全提醒文案模板
├── docs/                 # 文档目录
│   ├── deployment.md     # 部署教程
│   └── configuration.md  # 环境变量、运行时配置与管理指令
├── .github/workflows/    # CI/CD 工作流
│   └── deploy.yml        # 自动化构建部署脚本
├── wrangler.jsonc        # 配置文件
├── build.js              # 单文件打包脚本
├── package.json          # 项目配置与构建命令
└── README.md
```

## 快速开始

### 方式一：GitHub Actions 自动部署（推荐）

1. 在 GitHub 仓库配置部署凭据（`CF_API_TOKEN`、`CF_ACCOUNT_ID`、`KV_NAMESPACE_ID`）与非敏感业务变量，敏感凭据留在 Cloudflare。
2. 推送到 `main` 或在 Actions 页手动触发，自动构建并部署 Worker。
3. 在 Cloudflare Worker「变量和机密」中加密保存 `ENV_BOT_TOKEN`、`ENV_BOT_SECRET`、`ENV_ADMIN_UID`。
4. 访问 `https://你的worker域名/registerWebhook?secret=你的ENV_BOT_SECRET` 完成激活。

### 方式二：单文件直接部署

1. 本地执行 `node build.js` 打包生成 `worker.js`。
2. 在 Cloudflare 创建 Worker，绑定 KV（变量名 `nfd`）并配置环境变量。
3. 将 `worker.js` 内容粘贴到在线编辑器部署，访问注册地址激活 Webhook。

## 文档

- [部署指南](docs/deployment.md)：凭据配置、三种部署方式与按需打包机制
- [配置与管理手册](docs/configuration.md)：环境变量、面板运行时配置与管理指令

## 参考

- [telegram-bot-cloudflare](https://github.com/cvzi/telegram-bot-cloudflare)
