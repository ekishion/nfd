// ==============================================================================
// src/moderation.js - 审查引擎（黑名单、频控、危险文件、头像与正则关键词）
// ==============================================================================

import { getAdminUid, asArray } from './config.js';
import { getMemoryCache, setMemoryCache } from './memory-cache.js';
import {
  cachedKvGetJson,
  cachedKvPutJson,
  kvGetJson,
  kvPutJson,
  kvGetText,
  kvPutText,
  incrementStat,
  fetchKeywordDb,
  getRuntimeConfig,
} from './cache.js';
import { requestTelegram, getChat, sendMarkdown } from './telegram.js';
import {
  getMessageText,
  getMessageSearchableText,
  mdLine,
  buildUserName,
  getSenderKey,
  normalizeMessageText,
  parseKeywordRule,
  matchKeywordRules,
} from './format.js';

export async function isUserBlocked(chatId) {
  return cachedKvGetJson(`isblocked-${chatId}`, 60000, false);
}

export async function setUserBlocked(chatId, blocked) {
  return cachedKvPutJson(`isblocked-${chatId}`, blocked);
}

export async function checkFloodLimit(chatId, config) {
  if (!config.flood_protect) return { blocked: false };

  const now = Date.now();
  const muteKey = `flood-mute-${chatId}`;
  const muteUntil = Number(getMemoryCache(muteKey) || (await kvGetText(muteKey, '0')) || 0);
  if (muteUntil > now) {
    return { blocked: true, remainingSeconds: Math.ceil((muteUntil - now) / 1000) };
  }

  const windowMs = (config.flood_window_seconds || 10) * 1000;
  const historyKey = `flood-history-${chatId}`;
  const history = asArray(getMemoryCache(historyKey) || []);
  const validHistory = history.filter((ts) => now - ts < windowMs);
  validHistory.push(now);
  setMemoryCache(historyKey, validHistory, windowMs);

  if (validHistory.length > (config.flood_limit || 5)) {
    const muteSeconds = config.flood_mute_seconds || 60;
    const muteExpires = now + muteSeconds * 1000;
    setMemoryCache(muteKey, muteExpires, muteSeconds * 1000);
    await kvPutText(muteKey, String(muteExpires), { expirationTtl: muteSeconds });
    await incrementStat('flood-blocked');
    return { blocked: true, remainingSeconds: muteSeconds, triggeredNow: true };
  }

  return { blocked: false };
}

export async function checkUserHasPhoto(userId) {
  const numericId = Number(userId);
  if (!numericId || Number.isNaN(numericId) || numericId <= 0) return true;

  const key = `has-photo-${numericId}`;
  const cached = getMemoryCache(key);
  if (typeof cached === 'boolean') return cached;

  const kvVal = await kvGetJson(key, null);
  if (typeof kvVal === 'boolean') {
    setMemoryCache(key, kvVal, kvVal ? 3600000 : 300000);
    return kvVal;
  }

  try {
    const res = await requestTelegram('getUserProfilePhotos', { user_id: numericId, limit: 1 });
    if (!res.ok) return true; // fail open on error
    const hasPhoto = Boolean(res.result && Number(res.result.total_count) > 0);
    const ttl = hasPhoto ? 3600 : 300;
    setMemoryCache(key, hasPhoto, ttl * 1000);
    await kvPutJson(key, hasPhoto, { expirationTtl: ttl });
    return hasPhoto;
  } catch (e) {
    console.error(JSON.stringify({ error: 'checkUserHasPhoto-failed', userId, message: e.message }));
    return true;
  }
}

export async function getUserBio(userId) {
  const numericId = Number(userId);
  if (!numericId || Number.isNaN(numericId) || numericId <= 0) return '';

  const key = `user-bio-${numericId}`;
  const cached = await cachedKvGetJson(key, 1800000, null);
  if (typeof cached === 'string') return cached;

  try {
    const res = await getChat(numericId);
    if (!res.ok) return '';
    const bio = String(res.result?.bio || '').trim();
    await cachedKvPutJson(key, bio, 1800000, { expirationTtl: 3600 });
    return bio;
  } catch (e) {
    console.error(JSON.stringify({ error: 'getUserBio-failed', userId, message: e.message }));
    return '';
  }
}

export async function getKeywordRules() {
  const cacheKey = 'merged-keyword-rules';
  const cached = getMemoryCache(cacheKey);
  if (cached) return cached;

  const fromKv = await cachedKvGetJson('keyword-rules', 120000, []);
  const fromDb = await fetchKeywordDb();
  const rawList = Array.from(new Set([...asArray(fromDb), ...asArray(fromKv)]));

  const parsedRules = rawList.map(parseKeywordRule).filter(Boolean);
  setMemoryCache(cacheKey, parsedRules, 60000);
  return parsedRules;
}

export async function findBlockedKeyword(message, config = null, extraText = '') {
  const shouldScreenNickname = config ? config.screen_nickname !== false : true;
  let rawContent = shouldScreenNickname ? getMessageSearchableText(message) : getMessageText(message);
  if (extraText) {
    rawContent = rawContent ? `${rawContent} ${extraText}` : extraText;
  }
  if (!rawContent) return null;

  const normalized = normalizeMessageText(rawContent);
  return matchKeywordRules(normalized, await getKeywordRules());
}

export async function recordKeywordViolation(message, keyword, config = null) {
  if (!config) config = await getRuntimeConfig();
  const senderKey = getSenderKey(message);
  const key = `keyword-violation-${senderKey}`;
  const current = await kvGetJson(key, { count: 0, expiresAt: 0 });
  const now = Date.now();
  const count = current.expiresAt > now ? Number(current.count || 0) + 1 : 1;
  const ttl = config.keyword_violation_ttl_seconds;
  const record = {
    count,
    lastKeyword: keyword,
    updatedAt: now,
    expiresAt: now + ttl * 1000,
  };
  await kvPutJson(key, record, { expirationTtl: ttl });
  return record;
}

const BLOCKED_SNAPSHOT_TTL_SECONDS = 7 * 24 * 3600;

function summarizeBlockedMessage(message) {
  let kind = 'text';
  if (message?.photo) kind = 'photo';
  else if (message?.document) kind = 'document';
  else if (message?.sticker) kind = 'sticker';
  else if (message?.voice) kind = 'voice';
  else if (message?.video) kind = 'video';
  else if (message?.animation) kind = 'animation';
  else if (message?.audio) kind = 'audio';
  else if (message?.poll) kind = 'poll';
  else if (message?.location) kind = 'location';
  else if (message?.contact) kind = 'contact';

  return {
    chat_id: String(message?.chat?.id || ''),
    message_id: message?.message_id,
    kind,
    file_name: message?.document?.file_name || '',
    text: String(getMessageText(message) || '').slice(0, 3000),
  };
}

export async function getBlockedSnapshot(snapshotId) {
  return kvGetJson(`blocked-msg-${snapshotId}`, null);
}

export async function notifyKeywordBlocked(message, matchResult, violation, config, batchMessages = null) {
  await incrementStat('keyword-blocked');
  const ruleName = typeof matchResult === 'string' ? matchResult : matchResult.rule;
  const snippet = typeof matchResult === 'object' && matchResult?.snippet ? matchResult.snippet : '';
  const senderName = buildUserName(message.from || {});
  const senderKey = getSenderKey(message);

  if (!config.notice_admin) return null;
  const alertChatId = config.alert_chat_id || getAdminUid();
  if (!alertChatId) return null;

  const lines = [
    '*人偶拦下了一条留言*',
    mdLine('触发规则', ruleName),
  ];

  if (snippet && snippet !== ruleName) {
    lines.push(mdLine('命中切片', snippet));
  }

  lines.push(mdLine('客人', senderName));
  if (message.chat?.type && message.chat.type !== 'private') {
    lines.push(mdLine('来源会话', `${message.chat.title || message.chat.id} / ${message.chat.type}`));
  }
  lines.push(
    mdLine('累计次数', violation.count),
    mdLine('用户ID', senderKey),
  );

  if (config.auto_block && violation.count >= config.violation_limit) {
    lines.push(mdLine('处理', '已自动拉入黑名单'));
  }

  // 留存拦截快照供管理员查看原文/误拦放行（7 天后自动过期）
  const snapshotId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const snapshotMessages = Array.isArray(batchMessages) && batchMessages.length ? batchMessages : [message];
  await kvPutJson(`blocked-msg-${snapshotId}`, {
    id: snapshotId,
    senderKey,
    senderName,
    rule: ruleName,
    snippet,
    violationCount: violation.count,
    blockedAt: Date.now(),
    expiresAt: Date.now() + BLOCKED_SNAPSHOT_TTL_SECONDS * 1000,
    messages: snapshotMessages.map(summarizeBlockedMessage),
  }, { expirationTtl: BLOCKED_SNAPSHOT_TTL_SECONDS });

  const extra = config.alert_thread_id ? { message_thread_id: config.alert_thread_id } : {};
  return sendMarkdown(alertChatId, lines.join('\n'), {
    ...extra,
    reply_markup: {
      inline_keyboard: [[
        { text: '查看原文', callback_data: `bview:${snapshotId}` },
        { text: '放行转达', callback_data: `brelease:${snapshotId}` },
      ]],
    },
  });
}
