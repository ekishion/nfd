// ==============================================================================
// src/config.js - 配置、常量与动态环境变量访问器
// ==============================================================================

import defaultStartMessage from '../data/startMessage.md';

// 构建版本号：build.js 打包时替换为构建时间戳，Worker 检测到变化即在首个请求重置
// runtime-settings 与临时缓存（见 index.js ensureKvFresh）；wrangler 直接部署 src 时为 'dev'
export const BUILD_VERSION = 'dev';

export const WEBHOOK = '/endpoint';
export const PARSE_MODE = 'MarkdownV2';
export const MESSAGE_MAP_TTL = 30 * 24 * 3600;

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

export function getEnableForumTopics() {
  return getOptionalEnv('ENV_ENABLE_FORUM_TOPICS', 'false') === 'true';
}

export function getTimezone() {
  return getOptionalEnv('ENV_TIMEZONE', 'Asia/Shanghai');
}

export const ADMIN_GREETING = '*管理人好喵*，这里是人偶！\n\n发送 `/panel` 可打开交互式控制面板，发送 `/help` 可查看管理手册。';

export const DEFAULT_START_MESSAGE = typeof defaultStartMessage === 'string' && defaultStartMessage
  ? defaultStartMessage.trim()
  : [
      '您好 {username}，这里是人偶。',
      '',
      '请在下方直接发送文字、图片或文件，我会帮您转达给管理人。',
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
    notice_admin: true,
    notice_user: true,
    flood_protect: true,
    flood_limit: 5,
    flood_window_seconds: 10,
    flood_mute_seconds: 60,
    block_executables: true,
    aggregate_messages: true,
    aggregate_window_seconds: 30,
    auto_delete_notice: true,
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
