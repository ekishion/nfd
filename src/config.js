// ==============================================================================
// src/config.js - 配置、常量与动态环境变量访问器
// ==============================================================================

import defaultStartMessage from '../data/startMessage.md';
import defaultNotification from '../data/notification.txt';

// 构建版本号：build.js 打包时替换为构建时间戳，Worker 检测到变化即在首个请求重置
// runtime-settings 与临时缓存（见 index.js ensureKvFresh）；wrangler 直接部署 src 时为 'dev'
export const BUILD_VERSION = 'dev';

export const WEBHOOK = '/endpoint';
export const PARSE_MODE = 'MarkdownV2';
export const NOTIFY_INTERVAL = 3600 * 1000;
export const FRAUD_CACHE_TTL = 30 * 60 * 1000;
export const MESSAGE_MAP_TTL = 30 * 24 * 3600;
// Workers waitUntil 墙钟上限约 30 秒，内联延迟需留出余量，超出部分由 scheduled 兜底
export const MAX_INLINE_DELAY_SECONDS = 25;

export function getToken() {
  return getOptionalEnv('ENV_BOT_TOKEN');
}

export function getSecret() {
  return getOptionalEnv('ENV_BOT_SECRET');
}

export function getAdminUid() {
  return String(getOptionalEnv('ENV_ADMIN_UID', ''));
}

export function getForwardChatId() {
  const custom = getOptionalEnv('ENV_FORWARD_CHAT_ID');
  return custom ? String(custom) : getAdminUid();
}

export function getForwardThreadId() {
  const tid = getOptionalEnv('ENV_FORWARD_THREAD_ID');
  return tid && /^\d+$/.test(tid) ? Number(tid) : null;
}

export function getAlertChatId() {
  const custom = getOptionalEnv('ENV_ALERT_CHAT_ID');
  return custom ? String(custom) : getForwardChatId();
}

export function getAlertThreadId() {
  const tid = getOptionalEnv('ENV_ALERT_THREAD_ID');
  return tid && /^\d+$/.test(tid) ? Number(tid) : null;
}

export function getListenChatIds() {
  return String(getOptionalEnv('ENV_LISTEN_CHAT_IDS', ''))
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

export function getBotCommands() {
  const raw = String(getOptionalEnv('ENV_BOT_COMMANDS', '')).trim();
  if (!raw) return null;

  let parsed = null;
  // 1) JSON 数组格式：[{"command":"panel","description":"控制面板"}]
  try {
    const json = JSON.parse(raw);
    if (Array.isArray(json)) {
      parsed = normalizeBotCommands(json.map((item) => ({ command: item?.command, description: item?.description })));
    }
  } catch {
    parsed = null;
  }

  // 2) 简写格式：panel:控制面板,stats:统计数据
  if (!parsed) {
    parsed = normalizeBotCommands(
      raw.split(',').map((pair) => {
        const idx = pair.indexOf(':');
        if (idx <= 0) return null;
        return { command: pair.slice(0, idx).trim(), description: pair.slice(idx + 1).trim() };
      }),
    );
  }

  if (parsed) return parsed;
  console.warn(JSON.stringify({ warning: 'ENV_BOT_COMMANDS 无法解析为有效指令清单，命令菜单未注册' }));
  return null;
}

// Telegram 指令名仅允许小写字母、数字与下划线（1-32 位）
function normalizeBotCommands(pairs) {
  const commands = asArray(pairs)
    .map((item) => ({
      command: String(item?.command || '').trim().replace(/^\//, '').toLowerCase(),
      description: String(item?.description || '').trim(),
    }))
    .filter((item) => /^[a-z0-9_]{1,32}$/.test(item.command) && item.description);
  return commands.length ? commands : null;
}

export function getEnableForumTopics() {
  return getOptionalEnv('ENV_ENABLE_FORUM_TOPICS', 'false') === 'true';
}

// 可选功能的「默认开启」模式开关：显式设为 false/0/off/no 视为关闭（与 build.js FEATURE_OFF_VALUES 保持一致）
const FEATURE_OFF_VALUES = ['false', '0', 'off', 'no'];

export function isFeatureOff(name, fallback = 'true') {
  return FEATURE_OFF_VALUES.includes(String(getOptionalEnv(name, fallback)).trim().toLowerCase());
}

export function getEnableFraudCheck() {
  return !isFeatureOff('ENV_ENABLE_FRAUD_CHECK');
}

export function getKeywordDbUrl() {
  return getOptionalEnv('ENV_KEYWORD_DB_URL', 'https://raw.githubusercontent.com/ekishion/nfd/main/data/keyword.db');
}

export function getNotificationUrl() {
  return getOptionalEnv('ENV_NOTIFICATION_URL');
}

export function getStartMsgUrl() {
  return getOptionalEnv('ENV_START_MESSAGE_URL');
}

export function getTimezone() {
  return getOptionalEnv('ENV_TIMEZONE', 'Asia/Shanghai');
}

export const ADMIN_COMMANDS = new Set([
  '/help',
  '/panel',
  '/config',
  '/stats',
  '/keywords',
  '/addkeyword',
  '/delkeyword',
  '/synckeywords',
  '/block',
  '/unblock',
  '/checkblock',
  '/quick',
  '/q',
  '/quicks',
  '/addquick',
  '/delquick',
  '/away',
  '/back',
  '/user',
  '/tag',
  '/clearkv',
  '/cleankv',
]);

export const ADMIN_GREETING = '*管理人好喵*，这里是人偶！\n\n发送 `/panel` 可打开交互式控制面板，发送 `/help` 可查看管理手册。';

export const DEFAULT_START_MESSAGE = typeof defaultStartMessage === 'string' && defaultStartMessage
  ? defaultStartMessage.trim()
  : [
      '您好 {username}，这里是人偶。',
      '',
      '请在下方直接发送文字、图片或文件，我会帮您转达给管理人。',
    ].join('\n');

export const DEFAULT_NOTIFICATION = typeof defaultNotification === 'string' && defaultNotification
  ? defaultNotification.trim()
  : [
      '*交易安全提醒*',
      '',
      '1\\. 交易前请核实对方在论坛的身份与信用记录。',
      '2\\. 付款或交付前，请确认商品、账号或服务真实可用。',
      '3\\. 涉及较大金额建议使用中介担保。',
      '4\\. 如遇可疑情况，请及时在群内或论坛反馈。',
    ].join('\n');

// 运行时配置的出厂默认值：审查与调优项不再提供环境变量，
// 统一通过 /panel 或管理指令调整（存 KV runtime-settings 热生效）
export function getDefaultConfig() {
  return {
    req_username: false,
    req_photo: false,
    req_bio: false,
    screen_nickname: true,
    screen_bio: true,
    block_bio_links: false,
    auto_block: true,
    violation_limit: 3,
    delay_seconds: 0,
    notice_admin: true,
    notice_user: true,
    enable_notify: true,
    flood_protect: true,
    flood_limit: 5,
    flood_window_seconds: 10,
    flood_mute_seconds: 60,
    block_executables: true,
    away_mode: false,
    away_message: '人偶现在外出中，稍后会尽快回复您的留言喵。',
    user_ack_cooldown_ms: 30000,
    command_warning_cooldown_ms: 60000,
    keyword_violation_ttl_seconds: 86400,
    // 路由目标与话题模式始终以最新环境变量为准，防止历史 KV 记录锁定旧值
    forward_chat_id: getForwardChatId(),
    forward_thread_id: getForwardThreadId(),
    alert_chat_id: getAlertChatId(),
    alert_thread_id: getAlertThreadId(),
    enable_forum_topics: getEnableForumTopics(),
  };
}

export function getOptionalEnv(name, fallback = '') {
  if (Object.prototype.hasOwnProperty.call(globalThis, name)) {
    const val = String(globalThis[name] ?? '').trim();
    if (val !== '') return val;
  }
  return fallback;
}

export function asArray(value) {
  return Array.isArray(value) ? value : [];
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
