# 部署指南

三种部署方式：GitHub Actions 自动部署（推荐）、Cloudflare 控制台单文件部署、Wrangler CLI。

---

## 方式一：GitHub Actions 自动部署

### 1. 凭据分三处存放

| 存放位置 | 放什么 | 行为 |
| :--- | :--- | :--- |
| GitHub Secrets | 部署凭据 | 只用于部署流程，不进运行时 |
| GitHub Variables | 非敏感业务变量 | 每次部署注入 Worker（wrangler `vars`） |
| Cloudflare 加密密钥 | 敏感业务凭据 | 配置一次，部署不覆盖 |

> `wrangler deploy` 携带 `vars` 时会整体替换 Worker 上的明文变量，控制台手工维护的明文变量会被清掉，所以敏感配置必须放加密密钥。

#### Cloudflare 侧凭据

- **Account ID**：Compute (Workers) -> Workers & Pages 右侧栏
- **KV ID**：Storage & Databases -> KV 中 `nfd` 命名空间的 32 位 ID
- **API Token**：My Profile -> API Tokens，具备 Workers 编辑权限

#### GitHub Secrets

| 名称 | 说明 |
| :--- | :--- |
| `CF_API_TOKEN` | Cloudflare API 令牌（Workers 编辑权限） |
| `CF_ACCOUNT_ID` | Cloudflare Account ID |
| `KV_NAMESPACE_ID` | `nfd` KV 命名空间的 32 位 ID |

#### GitHub Variables（常用）

| 名称 | 示例 |
| :--- | :--- |
| `ENV_FORWARD_CHAT_ID` | `-1004358728615` |
| `ENV_ALERT_THREAD_ID` | `9` |
| `ENV_ENABLE_FORUM_TOPICS` | `true` |
| `ENV_LISTEN_CHAT_IDS` | `-1001111111111,-1002222222222` |
| `ENV_BOT_COMMANDS` | `panel:控制面板,stats:统计数据` |

> 全部变量见[配置手册 · 环境变量](configuration.md#环境变量)；审查与频控调优走[面板运行时配置](configuration.md#运行时配置面板管理)，不使用环境变量。

### 2. 触发部署

推送 `main` 分支，或在 Actions 页面点击 Run workflow。

### 3. 配置 Cloudflare 加密密钥

Worker「设置 -> 变量和机密」中加密保存：

| 变量名 | 说明 |
| :--- | :--- |
| `ENV_BOT_TOKEN` | Telegram Bot Token |
| `ENV_BOT_SECRET` | Webhook 认证密钥 |
| `ENV_ADMIN_UID` | 管理员 Telegram 纯数字 UID |

> 若曾把 `ENV_ADMIN_UID` 配在 GitHub，请改配到 Cloudflare 加密密钥——当前流程不再从 GitHub 注入它。

### 4. 激活 Webhook

访问 `https://你的worker域名/registerWebhook?secret=你的ENV_BOT_SECRET`，返回 `Ok` 即上线。

---

## 方式二：单文件直接部署

1. 本地 `node build.js` 生成 `worker.js`。
2. Cloudflare 创建 Worker，绑定 KV（变量名 `nfd`）并配置环境变量。
3. 粘贴 `worker.js` 内容到在线编辑器部署，访问注册地址激活。

---

## 方式三：Wrangler CLI

```bash
npx wrangler secret put ENV_BOT_TOKEN
npx wrangler secret put ENV_BOT_SECRET
npx wrangler secret put ENV_ADMIN_UID
npx wrangler deploy
```

部署后访问 `/registerWebhook?secret=你的ENV_BOT_SECRET` 激活。

---

## 可选：定时触发器（cron）

转发延迟（面板可调）依赖 `waitUntil` 内联等待，Worker 单次请求约 30 秒上限，进程被回收后遗留的延迟批次由定时触发器兜底补发。在 `wrangler.jsonc` 取消注释（或控制台添加 Cron 触发器）：

```jsonc
"triggers": {
  "crons": ["*/1 * * * *"]
}
```

---

## 按需打包（构建裁剪）机制

`node build.js` 从 `src/` 打包生成 `worker.js`。可选模块遵循「环境变量未配置就不参与打包」：构建时未命中的模块以等价 stub 替代，真实代码不进产物。

| 功能 | 开关变量 | 模式 | 裁剪后行为 |
| :--- | :--- | :--- | :--- |
| Bot 命令菜单 | `ENV_BOT_COMMANDS` | optIn | 不注册 `/` 菜单 |
| 论坛话题 | `ENV_ENABLE_FORUM_TOPICS` | optIn | 不自动建话题，转发正常 |
| 远程自定义文案 | `ENV_START_MESSAGE_URL` / `ENV_NOTIFICATION_URL` 任一 | optIn | 使用 `data/` 内置文案 |
| 诈骗库检测 | `ENV_ENABLE_FRAUD_CHECK` | optOut | 命中诈骗库不再报警 |

- **optIn**：配置即打包，未配置注入 stub
- **optOut**：默认打包，显式设为 `false`/`0`/`off`/`no` 才裁剪
- 全量产物：`node build.js --all` 或 `BUILD_ALL=true`；`npm test` 会对裁剪与全量两种产物做语法检查与导入冒烟
- 运行时变量无法唤醒已裁剪的模块，需重新构建部署
- 新增可裁剪功能：在 `build.js` 的 `FEATURE_MODULES` 登记一条（name / file / mode / envs / stub），stub 导出名与签名须与真实模块一致

---

## 安全注意事项

- 务必配置 `ENV_BOT_SECRET`：未配置时 Webhook 无鉴权，任何人可伪造更新（日志有警告）
- `/registerWebhook` 支持 URL 参数 `?secret=`、请求头 `X-Telegram-Bot-Api-Secret-Token` 或 `x-secret`；URL 参数会进入浏览器历史与访问日志，优先用请求头，泄露后立即换密钥重新注册

---

## 常见问题

- **部署 Unauthorized**：检查 API Token 权限与 Account ID
- **变量没生效**：分清存放位置——部署凭据只读 Secrets，业务变量只读 Variables（配成 Secrets 会被忽略），敏感凭据只认 Cloudflare 加密密钥
- **Webhook 提示 Unauthorized**：核对 `?secret=` 与 `ENV_BOT_SECRET` 一致
- **收不到留言**：确认 `ENV_ADMIN_UID` 为纯数字 ID，KV 绑定变量名为 `nfd`
