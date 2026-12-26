// ==============================================================================
// src/cache.js - 内存缓存封装、KV 读写与运行时配置
// ==============================================================================

import {
  getDefaultConfig,
  getForwardChatId,
  getForwardThreadId,
  getAlertChatId,
  getAlertThreadId,
  getEnableForumTopics,
  asArray,
} from './config.js';
import { getMemoryCache, setMemoryCache, invalidateMemoryCache } from './memory-cache.js';
import { sendPlainText, requestTelegram, deleteMessage } from './telegram.js';

export function getKv() {
  return typeof nfd !== 'undefined' ? nfd : null;
}

// 统一 KV 访问容错：无绑定时返回 fallback，异常只记日志不抛出
async function withKv(action, fallback, errorEvent, meta = {}) {
  const kv = getKv();
  if (!kv) return fallback;
  try {
    return await action(kv);
  } catch (err) {
    console.error(JSON.stringify({ error: errorEvent, ...meta, message: err.message }));
    return fallback;
  }
}

export function kvGetText(key, fallback = '') {
  return withKv(async (kv) => {
    const val = await kv.get(key);
    return val !== null && val !== undefined ? val : fallback;
  }, fallback, 'kvGetText-failed', { key });
}

export function kvList(prefix, limit = 100) {
  return withKv(async (kv) => {
    if (typeof kv.list !== 'function') return [];
    const res = await kv.list({ prefix, limit });
    return asArray(res?.keys);
  }, [], 'kvList-failed', { prefix });
}

export function kvPutText(key, value, options = {}) {
  return withKv((kv) => kv.put(key, String(value), options), undefined, 'kvPutText-failed', { key });
}

export function kvDelete(key) {
  return withKv((kv) => kv.delete(key), undefined, 'kvDelete-failed', { key });
}

export function kvGetJson(key, fallback = null) {
  return withKv(async (kv) => {
    const value = await kv.get(key, { type: 'json' });
    return value === null || value === undefined ? fallback : value;
  }, fallback, 'kvGetJson-failed', { key });
}

export function kvPutJson(key, value, options = {}) {
  return withKv((kv) => kv.put(key, JSON.stringify(value), options), undefined, 'kvPutJson-failed', { key });
}

export async function cachedKvGetJson(key, ttlMs = 60000, fallback = null) {
  const mem = getMemoryCache(key);
  if (mem !== undefined) return mem;
  const value = await kvGetJson(key, fallback);
  setMemoryCache(key, value, ttlMs);
  return value;
}

export async function cachedKvPutJson(key, value, ttlMs = 60000, kvOptions = {}) {
  setMemoryCache(key, value, ttlMs);
  return kvPutJson(key, value, kvOptions);
}

// 运行时动态配置（KV > 环境变量 > 默认值）
export async function getRuntimeConfig() {
  const cached = getMemoryCache('runtime-config');
  if (cached) return cached;

  const kvCfg = await kvGetJson('runtime-settings', {});
  const defaults = getDefaultConfig();
  const merged = {
    ...defaults,
    ...(kvCfg && typeof kvCfg === 'object' ? kvCfg : {}),
    // 路由目标与话题模式始终以最新环境变量为准，防止历史 KV 记录锁定旧的私聊 UID
    forward_chat_id: getForwardChatId(),
    forward_thread_id: getForwardThreadId(),
    alert_chat_id: getAlertChatId(),
    alert_thread_id: getAlertThreadId(),
    enable_forum_topics: getEnableForumTopics(),
  };
  setMemoryCache('runtime-config', merged, 60000);
  return merged;
}

export async function updateRuntimeConfig(patch) {
  const currentKv = await kvGetJson('runtime-settings', {});
  const nextKv = { ...(currentKv && typeof currentKv === 'object' ? currentKv : {}), ...patch };
  // 剥离静态路由字段，防止持久化到 KV 中
  delete nextKv.forward_chat_id;
  delete nextKv.forward_thread_id;
  delete nextKv.alert_chat_id;
  delete nextKv.alert_thread_id;
  delete nextKv.enable_forum_topics;

  await kvPutJson('runtime-settings', nextKv);
  invalidateMemoryCache('runtime-config');
  return getRuntimeConfig();
}

// 遍历列出指定前缀的所有 KV Key（处理多页 cursor 分页）
export async function listAllKvKeys(prefix = '', maxKeys = 2000) {
  const kv = getKv();
  if (!kv || typeof kv.list !== 'function') return [];
  const results = [];
  let cursor;
  while (results.length < maxKeys) {
    try {
      const res = await kv.list({ prefix, limit: Math.min(1000, maxKeys - results.length), cursor });
      for (const item of asArray(res?.keys)) {
        const name = typeof item === 'string' ? item : item?.name;
        if (name) results.push(name);
      }
      if (res?.list_complete || !res?.cursor) break;
      cursor = res.cursor;
    } catch {
      break;
    }
  }
  return results;
}

async function checkCooldown(key, cooldownMs) {
  const now = Date.now();
  // KV 与内存缓存统一用 cd- 前缀，便于辨认与回收冷却记录
  const cooldownKey = `cd-${key}`;
  const mem = getMemoryCache(cooldownKey);
  if (mem && now - mem < cooldownMs) return false;

  const lastSentAt = Number((await kvGetText(cooldownKey, '0')) || 0);
  if (lastSentAt && now - lastSentAt < cooldownMs) {
    setMemoryCache(cooldownKey, lastSentAt, cooldownMs);
    return false;
  }

  setMemoryCache(cooldownKey, now, cooldownMs);
  // 冷却键自带过期时间（覆盖冷却窗口），避免长期运行下无限累积
  await kvPutText(cooldownKey, String(now), { expirationTtl: Math.max(60, Math.ceil(cooldownMs / 1000)) });
  return true;
}

export async function sendCooldownPlainText(chatId, key, text, cooldownMs, identityKey = null) {
  const allowed = await checkCooldown(key, cooldownMs);
  if (!allowed) return null;
  const sent = await sendPlainText(chatId, text);
  if (identityKey && sent?.ok && sent.result?.message_id) {
    const config = await getRuntimeConfig();
    if (config.auto_delete_notice !== false) {
      await rememberNoticeMessage(identityKey, chatId, sent.result.message_id);
    }
  }
  return sent;
}

// 客人侧冷却提示短期保留 48 小时（Telegram 仅允许 Bot 删除 48 小时内的消息），供下次发言清理
const NOTICE_TTL_SECONDS = 48 * 3600;

function noticeQueueKey(identityKey) {
  return `notices-${identityKey}`;
}

async function rememberNoticeMessage(identityKey, chatId, messageId) {
  const key = noticeQueueKey(identityKey);
  const cached = getMemoryCache(key);
  const existing = Array.isArray(cached) ? cached : await kvGetJson(key, []);
  const items = (Array.isArray(existing) ? existing : [])
    .filter((item) => item?.messageId)
    .concat({ chatId: String(chatId), messageId })
    .slice(-20);
  setMemoryCache(key, items, NOTICE_TTL_SECONDS * 1000);
  await kvPutJson(key, items, { expirationTtl: NOTICE_TTL_SECONDS });
}

// 客人再次发言时清理上一条机器人提示（优先内存缓存，KV 单键读取避免 list 最终一致延迟）
export async function flushNoticeMessages(identityKey, config = null) {
  if (!identityKey) return 0;
  if (!config) config = await getRuntimeConfig();
  if (config.auto_delete_notice === false) return 0;

  const key = noticeQueueKey(identityKey);
  const memItems = getMemoryCache(key);
  const kvItems = await kvGetJson(key, []);
  const merged = new Map();
  for (const item of [
    ...(Array.isArray(memItems) ? memItems : []),
    ...(Array.isArray(kvItems) ? kvItems : []),
  ]) {
    if (item?.chatId && item?.messageId) {
      merged.set(`${item.chatId}:${item.messageId}`, item);
    }
  }
  const items = [...merged.values()];
  invalidateMemoryCache(key);
  if (!items.length) return 0;
  await Promise.all(items.map((item) => deleteMessage({ chat_id: item.chatId, message_id: item.messageId })));
  await kvDelete(key);
  return items.length;
}

// 论坛话题映射（正反双向 key）
export async function getGuestTopicId(chatId) {
  const key = `guest-topic-${chatId}`;
  return cachedKvGetJson(key, 300000, null);
}

export async function setGuestTopicId(chatId, topicId) {
  const key = `guest-topic-${chatId}`;
  const reverseKey = `topic-guest-${topicId}`;
  await Promise.all([
    cachedKvPutJson(key, Number(topicId), 300000),
    cachedKvPutJson(reverseKey, String(chatId), 300000),
  ]);
  return topicId;
}

export async function clearGuestTopicMapping(chatId, topicId) {
  const key = `guest-topic-${chatId}`;
  const reverseKey = `topic-guest-${topicId}`;
  invalidateMemoryCache(key);
  invalidateMemoryCache(reverseKey);
  await Promise.all([kvDelete(key), kvDelete(reverseKey)]);
}

export async function getGuestIdByTopic(topicId) {
  const reverseKey = `topic-guest-${topicId}`;
  return cachedKvGetJson(reverseKey, 300000, null);
}

export async function getBotUsername() {
  const cacheKey = 'bot-username';
  const cached = getMemoryCache(cacheKey);
  if (cached) return cached;
  try {
    const data = await requestTelegram('getMe');
    if (data.ok && data.result?.username) {
      setMemoryCache(cacheKey, data.result.username, 86400000);
      return data.result.username;
    }
  } catch (err) {
    console.error(JSON.stringify({ error: 'getMe-failed', message: err.message }));
  }
  return '';
}
