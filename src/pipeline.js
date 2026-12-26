// ==============================================================================
// src/pipeline.js - 客人消息审查、短时聚合与转达
// ==============================================================================

import {
  MESSAGE_MAP_TTL,
  getForwardChatId,
  sleep,
} from './config.js';
import {
  getMemoryCache,
  setMemoryCache,
  invalidateMemoryCache,
} from './memory-cache.js';
import {
  kvGetJson,
  kvPutJson,
  kvDelete,
  kvList,
  getRuntimeConfig,
  sendCooldownPlainText,
  flushNoticeMessages,
  getGuestIdByTopic,
} from './cache.js';
import { resolveForumTopicThreadId } from './forum.js';
import {
  sendMarkdown,
  copyMessage,
  forwardMessage,
} from './telegram.js';
import {
  mdLine,
  buildMessageInfo,
  getSenderKey,
  adminMessageKeyboard,
} from './format.js';
import {
  isUserBlocked,
  setUserBlocked,
  checkUserHasPhoto,
  getUserBio,
  hasBioLinks,
  findBlockedKeyword,
  recordKeywordViolation,
  notifyKeywordBlocked,
  checkFloodLimit,
  isDangerousDocument,
} from './moderation.js';

async function rememberMessageMap(adminMessageId, guestChatId) {
  setMemoryCache(`msg-map-${adminMessageId}`, String(guestChatId), 3600000);
  return kvPutJson(`msg-map-${adminMessageId}`, String(guestChatId), {
    expirationTtl: MESSAGE_MAP_TTL,
  });
}

// 记录携带管理键盘的转达消息，供指令改状态后联动刷新键盘（见 admin.js refreshGuestKeyboard）
async function rememberKeyboardMessage(senderKey, chatId, messageId) {
  const record = { chatId: String(chatId), messageId };
  setMemoryCache(`kb-msg-${senderKey}`, record, 3600000);
  return kvPutJson(`kb-msg-${senderKey}`, record, {
    expirationTtl: MESSAGE_MAP_TTL,
  });
}

// 转达成功后的映射登记：copy/forward 与放行补发共用
async function recordDelivery(messageId, senderKey, isLast, forwardChatId) {
  if (!(messageId > 0)) return;
  await rememberMessageMap(messageId, senderKey);
  if (isLast) await rememberKeyboardMessage(senderKey, forwardChatId, messageId);
}

// 放行此前被关键词拦截的留言：把原消息补转达到转发会话并挂上管理键盘
export async function releaseBlockedMessages(snapshot, config = null) {
  if (!config) config = await getRuntimeConfig();
  const forwardChatId = config.forward_chat_id || getForwardChatId();
  if (!forwardChatId) return { ok: false, reason: 'no-forward-chat' };

  const senderKey = snapshot.senderKey;
  const threadParam = config.forward_thread_id ? { message_thread_id: config.forward_thread_id } : {};
  const guestLabel = `${snapshot.senderName || senderKey} (${senderKey})`;
  await sendMarkdown(
    forwardChatId,
    [
      '*放行转达（此前被关键词拦截）*',
      mdLine('客人', guestLabel),
      mdLine('原拦截规则', snapshot.rule || '-'),
    ].join('\n'),
    threadParam,
  );

  const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  const blocked = Boolean(await isUserBlocked(senderKey));
  let delivered = 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const isLast = i === messages.length - 1;
    const copyReq = await copyMessage({
      chat_id: forwardChatId,
      from_chat_id: msg.chat_id,
      message_id: msg.message_id,
      ...threadParam,
      ...(isLast ? { reply_markup: adminMessageKeyboard(senderKey, blocked) } : {}),
    });
    if (copyReq.ok) {
      delivered += 1;
      await recordDelivery(copyReq.result?.message_id, senderKey, isLast, forwardChatId);
    }
  }

  if (!delivered) {
    await sendMarkdown(forwardChatId, '放行失败：原消息已被撤回或无法复制喵。', threadParam);
    return { ok: false, reason: 'unavailable' };
  }
  return { ok: true, delivered };
}

const FORWARD_ORIGIN_ID_FIELDS = {
  user: (origin) => origin.sender_user?.id,
  chat: (origin) => origin.sender_chat?.id,
  channel: (origin) => origin.chat?.id,
};

async function lookupMessageMap(messageId) {
  const cached = getMemoryCache(`msg-map-${messageId}`);
  if (cached) return cached;
  return kvGetJson(`msg-map-${messageId}`, null);
}

export async function getMappedGuestId(adminMessage) {
  if (!adminMessage) return null;

  // 1. Check if message is sent inside a Forum Topic
  const threadId = adminMessage.message_thread_id;
  if (threadId) {
    const topicGuestId = await getGuestIdByTopic(threadId);
    if (topicGuestId) return topicGuestId;
  }

  // 2. Check reply message ID mapping (when admin replies to a forwarded message)
  // 3. Check current message ID mapping (when button callback is clicked on the forwarded message itself)
  for (const messageId of [adminMessage.reply_to_message?.message_id, adminMessage.message_id]) {
    if (!messageId) continue;
    const mapped = await lookupMessageMap(messageId);
    if (mapped) return mapped;
  }

  // 4. Check Telegram Bot API 7.0+ forward_origin structure
  const origin = adminMessage.forward_origin || adminMessage.external_reply?.origin;
  const originId = origin && FORWARD_ORIGIN_ID_FIELDS[origin.type]?.(origin);
  if (originId) {
    return String(originId);
  }

  // 5. Check legacy Telegram forward origin (fallback)
  const legacyId = adminMessage.forward_from?.id || adminMessage.forward_from_chat?.id;
  if (legacyId) {
    return String(legacyId);
  }

  return null;
}

// 短时聚合缓冲：同一客人的消息先攒起来，窗口结束后一次性审查并转达
const BATCH_INLINE_WAIT_CAP_SECONDS = 25;
const BATCH_TTL_SECONDS = 300;
const senderLocks = new Map();

function batchMsgsKey(senderKey) {
  return `batch-msgs-${senderKey}`;
}

function batchTokenKey(senderKey) {
  return `batch-token-${senderKey}`;
}

// 同 isolate 内按 sender 串行化队列读改写，避免并发更新互相覆盖
function withSenderLock(senderKey, task) {
  const previous = senderLocks.get(senderKey) || Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.catch(() => {}).finally(() => {
    if (senderLocks.get(senderKey) === settled) senderLocks.delete(senderKey);
  });
  senderLocks.set(senderKey, settled);
  return run;
}

async function appendPendingMessage(senderKey, message, windowSeconds) {
  return withSenderLock(senderKey, async () => {
    const key = batchMsgsKey(senderKey);
    const cached = getMemoryCache(key);
    const existing = cached && typeof cached === 'object' ? cached : await kvGetJson(key, null);
    const messages = Array.isArray(existing?.messages) ? existing.messages : [];
    const updated = {
      dueAt: Date.now() + windowSeconds * 1000,
      messages: messages.concat(message),
    };
    setMemoryCache(key, updated, BATCH_TTL_SECONDS * 1000);
    await kvPutJson(key, updated, { expirationTtl: BATCH_TTL_SECONDS });
  });
}

async function takePendingMessages(senderKey) {
  return withSenderLock(senderKey, async () => {
    const key = batchMsgsKey(senderKey);
    const cached = getMemoryCache(key);
    const existing = cached && typeof cached === 'object' ? cached : await kvGetJson(key, null);
    const messages = Array.isArray(existing?.messages) ? existing.messages : [];
    invalidateMemoryCache(key);
    await kvDelete(key);
    return messages;
  });
}

async function flushBatchForSender(senderKey, config = null) {
  const messages = await takePendingMessages(senderKey);
  if (!messages.length) return;
  if (!config) config = await getRuntimeConfig();
  messages.sort((a, b) => (Number(a.date) || 0) - (Number(b.date) || 0) || (Number(a.message_id) || 0) - (Number(b.message_id) || 0));
  await processGuestBatch(messages, config);
}

async function handleDelayedGuestMessage(message, config) {
  const senderKey = getSenderKey(message);
  const windowSeconds = Math.max(1, Number(config.aggregate_window_seconds) || 30);
  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tokenKey = batchTokenKey(senderKey);

  await appendPendingMessage(senderKey, message, windowSeconds);
  setMemoryCache(tokenKey, token, BATCH_TTL_SECONDS * 1000);

  // Worker waitUntil 墙钟上限约 30 秒，内联等待封顶；遗留批次由 scheduled 兜底
  await sleep(Math.min(windowSeconds, BATCH_INLINE_WAIT_CAP_SECONDS) * 1000);

  // 期间有新消息刷新过 token 时，由最新那条消息负责聚合转达
  if (getMemoryCache(tokenKey) !== token) return;
  await flushBatchForSender(senderKey, config);
}

// 兜底补发：内联等待被 Worker 生命周期中断时，由 scheduled 触发处理到期批次
export async function flushStalePendingBatches(config = null) {
  if (!config) config = await getRuntimeConfig();
  const keys = await kvList('batch-msgs-', 100);
  if (!keys.length) return;
  const now = Date.now();
  for (const k of keys) {
    const pending = await kvGetJson(k.name, null);
    if (!pending?.messages?.length) continue;
    if (Number(pending.dueAt) > now) continue;
    const senderKey = k.name.slice('batch-msgs-'.length);
    await flushBatchForSender(senderKey, config);
  }
}

export async function handleGuestMessage(message) {
  // 群聊/频道来源按实际发送者区分身份；回执与警告仍发回来源会话（成员可能禁止陌生私信）
  const senderKey = getSenderKey(message);
  const sourceChatId = String(message.chat.id);
  const config = await getRuntimeConfig();
  const warningCooldown = config.command_warning_cooldown_ms;

  // 客人再次发言时清理此前机器人提示
  await flushNoticeMessages(senderKey, config);

  const reject = (key, text) => sendCooldownPlainText(
    sourceChatId,
    `${key}-${senderKey}`,
    text,
    warningCooldown,
    senderKey,
  );

  // 审查与用户检查互不依赖，并行执行
  const needsBio = Boolean(config.screen_bio !== false || config.req_bio || config.block_bio_links);
  const [isBlocked, userBio] = await Promise.all([
    isUserBlocked(senderKey),
    needsBio ? getUserBio(senderKey) : Promise.resolve(''),
  ]);

  if (isBlocked) {
    return reject('blocked-notice', '这里暂时不能继续留言了喵。');
  }

  // 防刷屏频控
  const floodCheck = await checkFloodLimit(senderKey, config);
  if (floodCheck.blocked) {
    return reject('flood-notice', `发送消息太频繁啦，请休息 ${floodCheck.remainingSeconds || 60} 秒后再试喵。`);
  }

  // 危险文件拦截
  if (config.block_executables && isDangerousDocument(message)) {
    return reject('exec-block', '抱歉，为了系统安全，不能转达可执行程序或安装包文件喵。');
  }

  if (config.req_username && !message.from?.username) {
    return reject('no-username', '请先在 Telegram 设置用户名（Username / @xxx）后再留言喵。');
  }

  if (config.req_photo) {
    const hasPhoto = await checkUserHasPhoto(senderKey);
    if (!hasPhoto) {
      return reject('no-photo', '请先在 Telegram 设置个人头像后再留言喵。');
    }
  }

  if (config.req_bio && !userBio) {
    return reject('no-bio', '请先在 Telegram 设置个人简介（Bio）后再留言喵。');
  }

  if (config.block_bio_links && hasBioLinks(userBio)) {
    return reject('bio-links', '抱歉，个人简介中包含引流或外链信息，暂不能转达留言喵。');
  }

  if (config.aggregate_messages !== false && Number(config.aggregate_window_seconds) > 0) {
    return handleDelayedGuestMessage(message, config);
  }
  return processGuestBatch([message], config);
}

async function processGuestBatch(messages, config) {
  if (!messages?.length) return;
  const firstMessage = messages[0];
  const senderKey = getSenderKey(firstMessage);
  const sourceChatId = String(firstMessage.chat.id);
  const forwardChatId = config.forward_chat_id || getForwardChatId();

  // 聚合窗口内客人可能已被拉黑
  if (await isUserBlocked(senderKey)) return;

  const userBio = config.screen_bio !== false ? await getUserBio(senderKey) : '';
  let blockedResult = null;
  let violatingMessage = null;
  for (const msg of messages) {
    const match = await findBlockedKeyword(msg, config, userBio);
    if (match?.matched) {
      blockedResult = match;
      violatingMessage = msg;
      break;
    }
  }

  if (blockedResult) {
    const targetMsg = violatingMessage || firstMessage;
    const violation = await recordKeywordViolation(targetMsg, blockedResult.rule, config);
    if (config.auto_block && violation.count >= config.violation_limit) {
      await setUserBlocked(senderKey, true);
    }
    await notifyKeywordBlocked(targetMsg, blockedResult, violation, config, messages);
    if (config.notice_user) {
      const text = violation.count >= config.violation_limit
        ? '多次发送不能转达的内容，这里暂时不能继续留言了喵。'
        : '这条留言含有暂时不能转达的词，人偶先收起来了喵。';
      return sendCooldownPlainText(
        sourceChatId,
        `keyword-notice-${senderKey}`,
        text,
        config.command_warning_cooldown_ms,
        senderKey,
      );
    }
    return;
  }

  if (!forwardChatId) {
    console.error(JSON.stringify({ error: 'no-forward-chat-id-configured', senderKey }));
    return;
  }

  let targetThreadId = config.forward_thread_id || null;
  let fromForumTopic = false;

  // Auto-create Forum Topic if enabled for supergroup（可选功能模块，见 src/forum.js）
  const forumThreadId = await resolveForumTopicThreadId(config, firstMessage, senderKey, forwardChatId);
  if (forumThreadId) {
    targetThreadId = forumThreadId;
    fromForumTopic = true;
  }

  let result = await sendBatchToThread(messages, senderKey, forwardChatId, firstMessage, targetThreadId);
  if (result.threadNotFound) {
    const resetTopic = fromForumTopic ? targetThreadId : null;
    const newTopicId = fromForumTopic
      ? await resolveForumTopicThreadId(config, firstMessage, senderKey, forwardChatId, { resetTopicId: targetThreadId })
      : null;
    const fallbackThreadId = config.forward_thread_id && config.forward_thread_id !== targetThreadId
      ? config.forward_thread_id
      : null;
    const nextThreadId = newTopicId || fallbackThreadId;
    if (nextThreadId !== targetThreadId) {
      console.warn(JSON.stringify({
        event: 'retry-with-thread',
        senderKey,
        oldThreadId: targetThreadId,
        newThreadId: nextThreadId,
        resetTopic,
      }));
      result = await sendBatchToThread(messages, senderKey, forwardChatId, firstMessage, nextThreadId);
    }
  }

  if (result.deliveredAny) {
    await handleGuestDelivered(firstMessage, config);
  }
}

function isThreadNotFound(res) {
  return !res?.ok && /message thread not found|topic_deleted|topic deleted/i.test(String(res?.description || ''));
}

async function sendBatchToThread(messages, senderKey, forwardChatId, firstMessage, targetThreadId) {
  const threadParam = targetThreadId ? { message_thread_id: targetThreadId } : {};
  const infoReq = await sendMarkdown(forwardChatId, buildMessageInfo(firstMessage, messages.length), threadParam);
  if (!infoReq.ok && isThreadNotFound(infoReq)) {
    return { deliveredAny: false, threadNotFound: true };
  }
  if (infoReq.ok) {
    await rememberMessageMap(infoReq.result.message_id, senderKey);
  }

  let deliveredAny = false;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const isLast = i === messages.length - 1;
    const copyReq = await copyMessage({
      chat_id: forwardChatId,
      from_chat_id: msg.chat.id,
      message_id: msg.message_id,
      ...threadParam,
      ...(isLast ? { reply_markup: adminMessageKeyboard(senderKey, false) } : {}),
    });

    if (copyReq.ok) {
      deliveredAny = true;
      await recordDelivery(copyReq.result?.message_id, senderKey, isLast, forwardChatId);
      continue;
    }
    if (isThreadNotFound(copyReq)) {
      return { deliveredAny, threadNotFound: true };
    }

    const forwardReq = await forwardMessage({
      chat_id: forwardChatId,
      from_chat_id: msg.chat.id,
      message_id: msg.message_id,
      ...threadParam,
    });

    if (forwardReq.ok) {
      deliveredAny = true;
      await recordDelivery(forwardReq.result?.message_id, senderKey, isLast, forwardChatId);
      continue;
    }
    if (isThreadNotFound(forwardReq)) {
      return { deliveredAny, threadNotFound: true };
    }

    await sendMarkdown(
      forwardChatId,
      [
        '*人偶转达失败*',
        mdLine('用户ID', senderKey),
        mdLine('错误', forwardReq.description || copyReq.description || 'Unknown error'),
      ].join('\n'),
      threadParam,
    );
  }

  return { deliveredAny, threadNotFound: false };
}

async function handleGuestDelivered(message, config) {
  const senderKey = getSenderKey(message);
  const sourceChatId = String(message.chat.id);
  await sendCooldownPlainText(
    sourceChatId,
    `deliver-ack-${senderKey}`,
    '留言已经交给管理人啦，人偶会乖乖等回信喵。',
    config.user_ack_cooldown_ms,
    senderKey,
  );
}
