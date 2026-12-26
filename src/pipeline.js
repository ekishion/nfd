// ==============================================================================
// src/pipeline.js - 客人消息审查与转达
// ==============================================================================

import {
  MESSAGE_MAP_TTL,
  getForwardChatId,
} from './config.js';
import {
  getMemoryCache,
  setMemoryCache,
} from './memory-cache.js';
import {
  kvGetJson,
  kvPutJson,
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

  // 建档、审查与用户检查互不依赖，并行执行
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

  return processGuestMessage(message, config, userBio);
}

async function processGuestMessage(message, config, userBio) {
  const senderKey = getSenderKey(message);
  const sourceChatId = String(message.chat.id);
  const forwardChatId = config.forward_chat_id || getForwardChatId();

  const blockedResult = await findBlockedKeyword(message, config, userBio);
  if (blockedResult) {
    const violation = await recordKeywordViolation(message, blockedResult.rule, config);
    if (config.auto_block && violation.count >= config.violation_limit) {
      await setUserBlocked(senderKey, true);
    }
    await notifyKeywordBlocked(message, blockedResult, violation, config);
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

  // Auto-create Forum Topic if enabled for supergroup（可选功能模块，见 src/forum.js）
  const forumThreadId = await resolveForumTopicThreadId(config, message, senderKey, forwardChatId);
  if (forumThreadId) {
    targetThreadId = forumThreadId;
  }

  const threadParam = targetThreadId ? { message_thread_id: targetThreadId } : {};
  const infoReq = await sendMarkdown(forwardChatId, buildMessageInfo(message), threadParam);
  if (infoReq.ok) {
    await rememberMessageMap(infoReq.result.message_id, senderKey);
  }

  const copyReq = await copyMessage({
    chat_id: forwardChatId,
    from_chat_id: message.chat.id,
    message_id: message.message_id,
    ...threadParam,
    reply_markup: adminMessageKeyboard(senderKey, false),
  });
  if (copyReq.ok) {
    await recordDelivery(copyReq.result?.message_id, senderKey, true, forwardChatId);
    await handleGuestDelivered(message, config);
    return;
  }

  const forwardReq = await forwardMessage({
    chat_id: forwardChatId,
    from_chat_id: message.chat.id,
    message_id: message.message_id,
    ...threadParam,
  });
  if (forwardReq.ok) {
    await recordDelivery(forwardReq.result?.message_id, senderKey, true, forwardChatId);
    await handleGuestDelivered(message, config);
    return;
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
