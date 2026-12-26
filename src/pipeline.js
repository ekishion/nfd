// ==============================================================================
// src/pipeline.js - 消息缓冲、延迟聚合与批量转达
// ==============================================================================

import {
  MESSAGE_MAP_TTL,
  NOTIFY_INTERVAL,
  MAX_INLINE_DELAY_SECONDS,
  DEFAULT_NOTIFICATION,
  getAdminUid,
  getForwardChatId,
  sleep,
} from './config.js';
import {
  getMemoryCache,
  setMemoryCache,
} from './memory-cache.js';
import {
  kvGetJson,
  kvPutJson,
  kvGetText,
  kvPutText,
  kvList,
  kvDelete,
  getRuntimeConfig,
  incrementStat,
  sendCooldownPlainText,
  getGuestTag,
  trackGuestProfile,
  getGuestIdByTopic,
} from './cache.js';
import { fetchNotificationText } from './remote-text.js';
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

export async function rememberMessageMap(adminMessageId, guestChatId) {
  setMemoryCache(`msg-map-${adminMessageId}`, String(guestChatId), 3600000);
  return kvPutJson(`msg-map-${adminMessageId}`, String(guestChatId), {
    expirationTtl: MESSAGE_MAP_TTL,
  });
}

// 记录携带管理键盘的转达消息，供指令改状态后联动刷新键盘（见 admin.js refreshGuestKeyboard）
export async function rememberKeyboardMessage(senderKey, chatId, messageId) {
  const record = { chatId: String(chatId), messageId };
  setMemoryCache(`kb-msg-${senderKey}`, record, 3600000);
  return kvPutJson(`kb-msg-${senderKey}`, record, {
    expirationTtl: MESSAGE_MAP_TTL,
  });
}

// 放行此前被关键词拦截的批次：把原消息补转达到转发会话并挂上管理键盘
export async function releaseBlockedMessages(snapshot, config = null) {
  if (!config) config = await getRuntimeConfig();
  const forwardChatId = config.forward_chat_id || getForwardChatId();
  if (!forwardChatId) return { ok: false, reason: 'no-forward-chat' };

  const senderKey = snapshot.senderKey;
  const threadParam = config.forward_thread_id ? { message_thread_id: config.forward_thread_id } : {};
  const guestTag = await getGuestTag(senderKey);
  const guestLabel = `${snapshot.senderName || senderKey}${guestTag ? ` [${guestTag}]` : ''} (${senderKey})`;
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
      if (copyReq.result?.message_id && copyReq.result.message_id > 0) {
        await rememberMessageMap(copyReq.result.message_id, senderKey);
        if (isLast) await rememberKeyboardMessage(senderKey, forwardChatId, copyReq.result.message_id);
      }
    }
  }

  if (!delivered) {
    await sendMarkdown(forwardChatId, '放行失败：原消息已被撤回或无法复制喵。', threadParam);
    return { ok: false, reason: 'unavailable' };
  }
  return { ok: true, delivered };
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
  const replyMessageId = adminMessage.reply_to_message?.message_id;
  if (replyMessageId) {
    const cached = getMemoryCache(`msg-map-${replyMessageId}`);
    if (cached) return cached;
    const kvVal = await kvGetJson(`msg-map-${replyMessageId}`, null);
    if (kvVal) return kvVal;
  }

  // 3. Check current message ID mapping (when button callback is clicked on the forwarded message itself)
  const currentMessageId = adminMessage.message_id;
  if (currentMessageId) {
    const cached = getMemoryCache(`msg-map-${currentMessageId}`);
    if (cached) return cached;
    const kvVal = await kvGetJson(`msg-map-${currentMessageId}`, null);
    if (kvVal) return kvVal;
  }

  // 4. Check Telegram Bot API 7.0+ forward_origin structure
  const origin = adminMessage.forward_origin || adminMessage.external_reply?.origin;
  if (origin) {
    if (origin.type === 'user' && origin.sender_user?.id) {
      return String(origin.sender_user.id);
    }
    if (origin.type === 'chat' && origin.sender_chat?.id) {
      return String(origin.sender_chat.id);
    }
    if (origin.type === 'channel' && origin.chat?.id) {
      return String(origin.chat.id);
    }
  }

  // 5. Check legacy Telegram forward origin (fallback)
  if (adminMessage.forward_from?.id) {
    return String(adminMessage.forward_from.id);
  }
  if (adminMessage.forward_from_chat?.id) {
    return String(adminMessage.forward_from_chat.id);
  }

  return null;
}

export async function handleGuestMessage(message) {
  // 群聊/频道来源按实际发送者区分身份；回执与警告仍发回来源会话（成员可能禁止陌生私信）
  const senderKey = getSenderKey(message);
  const sourceChatId = String(message.chat.id);
  const config = await getRuntimeConfig();
  const warningCooldown = config.command_warning_cooldown_ms;

  // 建档、统计与用户检查互不依赖，并行执行
  const needsBio = Boolean(config.screen_bio !== false || config.req_bio || config.block_bio_links);
  const [isBlocked, userBio] = await Promise.all([
    isUserBlocked(senderKey),
    needsBio ? getUserBio(senderKey) : Promise.resolve(''),
    incrementStat('guest-message'),
  ]);
  trackGuestProfile(message, senderKey, { bio: userBio });

  if (isBlocked) {
    await incrementStat('blocked-user-message');
    return sendCooldownPlainText(sourceChatId, `blocked-notice-${senderKey}`, '这里暂时不能继续留言了喵。', warningCooldown);
  }

  // 防刷屏频控
  const floodCheck = await checkFloodLimit(senderKey, config);
  if (floodCheck.blocked) {
    return sendCooldownPlainText(
      sourceChatId,
      `flood-notice-${senderKey}`,
      `发送消息太频繁啦，请休息 ${floodCheck.remainingSeconds || 60} 秒后再试喵。`,
      warningCooldown,
    );
  }

  // 危险文件拦截
  if (config.block_executables && isDangerousDocument(message)) {
    await incrementStat('executable-blocked');
    return sendCooldownPlainText(
      sourceChatId,
      `exec-block-${senderKey}`,
      '抱歉，为了系统安全，不能转达可执行程序或安装包文件喵。',
      warningCooldown,
    );
  }

  if (config.req_username && !message.from?.username) {
    await incrementStat('no-username-blocked');
    return sendCooldownPlainText(
      sourceChatId,
      `no-username-${senderKey}`,
      '请先在 Telegram 设置用户名（Username / @xxx）后再留言喵。',
      warningCooldown,
    );
  }

  if (config.req_photo) {
    const hasPhoto = await checkUserHasPhoto(senderKey);
    if (!hasPhoto) {
      await incrementStat('no-photo-blocked');
      return sendCooldownPlainText(
        sourceChatId,
        `no-photo-${senderKey}`,
        '请先在 Telegram 设置个人头像后再留言喵。',
        warningCooldown,
      );
    }
  }

  if (config.req_bio && !userBio) {
    await incrementStat('no-bio-blocked');
    return sendCooldownPlainText(
      sourceChatId,
      `no-bio-${senderKey}`,
      '请先在 Telegram 设置个人简介（Bio）后再留言喵。',
      warningCooldown,
    );
  }

  if (config.block_bio_links && hasBioLinks(userBio)) {
    await incrementStat('bio-links-blocked');
    return sendCooldownPlainText(
      sourceChatId,
      `bio-links-${senderKey}`,
      '抱歉，个人简介中包含引流或外链信息，暂不能转达留言喵。',
      warningCooldown,
    );
  }

  if (config.delay_seconds > 0) {
    return handleDelayedGuestMessage(message, config);
  }

  return processGuestMessageBatch([message], config);
}

// 延迟批次：每条消息存独立 key（写入天然原子，并发到达不会互相覆盖），
// pending-token-<sender> 作为批次认领凭据；旧版整批 key 不再读取，随原 TTL 自行过期
const PENDING_TTL_SECONDS = 300;
const CLAIM_TTL_SECONDS = 120;
const CLAIM_STALE_MS = 60 * 1000; // 认领超时视为处理方已失联，scheduled 可接管

function pendingMsgKey(senderKey, messageId) {
  return `pending-msgs-${senderKey}-${messageId}`;
}

function pendingTokenKey(senderKey) {
  return `pending-token-${senderKey}`;
}

// 尽力互斥：KV 是最终一致的，写入认领值后回读确认并不能严格证明独占，
// 极端并发窗口内仍可能双发——重复转达比丢留言可接受。
// CLAIM_TTL 故意大于 CLAIM_STALE_MS：认领值要先活过过期线，cron 才能凭它判断处理方是否失联
async function flushPendingBatch(senderKey, config) {
  const tokenKey = pendingTokenKey(senderKey);
  const claim = `claim:${Date.now()}`;
  await kvPutJson(tokenKey, claim, { expirationTtl: CLAIM_TTL_SECONDS });
  if ((await kvGetJson(tokenKey, null)) !== claim) return;

  const keys = await kvList(`pending-msgs-${senderKey}-`, 50);
  const batch = [];
  const claimedKeys = [];
  await Promise.all(keys.map(async (k) => {
    const msg = await kvGetJson(k.name, null);
    if (msg?.message_id) {
      batch.push(msg);
      claimedKeys.push(k.name);
    }
  }));
  if (!batch.length) return;

  // 按消息时间与 ID 排序，保证转达顺序与客人发送顺序一致
  batch.sort((a, b) => (Number(a.date) || 0) - (Number(b.date) || 0) || (Number(a.message_id) || 0) - (Number(b.message_id) || 0));
  await processGuestMessageBatch(batch, config);
  // 处理完成后才删 key（at-least-once）：中途崩溃整批留在 KV，由 scheduled 补发，
  // 代价是已转达的消息可能重复一次
  await Promise.all(claimedKeys.map((key) => kvDelete(key)));
}

export async function handleDelayedGuestMessage(message, config) {
  // 批次按发送者拆分，避免监听群里不同成员的消息混入同一批
  const senderKey = getSenderKey(message);
  const tokenKey = pendingTokenKey(senderKey);

  await kvPutJson(pendingMsgKey(senderKey, message.message_id), message, { expirationTtl: PENDING_TTL_SECONDS });
  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  await kvPutJson(tokenKey, token, { expirationTtl: PENDING_TTL_SECONDS });

  // 攒满一批提前转达（KV list 有最终一致延迟，少算时由下方超时兜底）
  const listed = await kvList(`pending-msgs-${senderKey}-`, 50);
  if (listed.length >= 10) {
    return flushPendingBatch(senderKey, config);
  }

  // Worker waitUntil 墙钟有限，内联最多等 MAX_INLINE_DELAY_SECONDS；若 isolate 提前被回收，
  // 遗留批次由 scheduled 触发 flushStalePendingBatches 兜底补发
  await sleep(Math.min(config.delay_seconds, MAX_INLINE_DELAY_SECONDS) * 1000);

  // token 已被更新的消息刷新（由它负责转达），或批次已被认领
  if ((await kvGetJson(tokenKey, null)) !== token) return;
  return flushPendingBatch(senderKey, config);
}

export async function processGuestMessageBatch(messages, config = null) {
  if (!messages || !messages.length) return;
  if (!config) config = await getRuntimeConfig();

  const firstMessage = messages[0];
  const senderKey = getSenderKey(firstMessage);
  const sourceChatId = String(firstMessage.chat.id);
  const forwardChatId = config.forward_chat_id || getForwardChatId();

  const isBlocked = await isUserBlocked(senderKey);
  if (isBlocked) {
    await incrementStat('blocked-user-message');
    return;
  }

  let blockedResult = null;
  let violatingMessage = null;
  const userBio = config?.screen_bio !== false ? await getUserBio(senderKey) : '';
  for (const msg of messages) {
    const match = await findBlockedKeyword(msg, config, userBio);
    if (match && match.matched) {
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
      await incrementStat('keyword-auto-blocked');
    }
    await notifyKeywordBlocked(targetMsg, blockedResult, violation, config, messages);
    if (config.notice_user) {
      const text = violation.count >= config.violation_limit
        ? '多次发送不能转达的内容，这里暂时不能继续留言了喵。'
        : '这条留言含有暂时不能转达的词，人偶先收起来了喵。';
      return sendCooldownPlainText(sourceChatId, `keyword-notice-${senderKey}`, text, config.command_warning_cooldown_ms);
    }
    return;
  }

  if (!forwardChatId) {
    console.error(JSON.stringify({ error: 'no-forward-chat-id-configured', senderKey }));
    return;
  }

  let targetThreadId = config.forward_thread_id || null;

  // Auto-create Forum Topic if enabled for supergroup（可选功能模块，见 src/forum.js）
  const forumThreadId = await resolveForumTopicThreadId(config, firstMessage, senderKey, forwardChatId);
  if (forumThreadId) {
    targetThreadId = forumThreadId;
  }

  const threadParam = targetThreadId ? { message_thread_id: targetThreadId } : {};
  const guestTag = await getGuestTag(senderKey);
  const infoReq = await sendMarkdown(
    forwardChatId,
    buildMessageInfo(firstMessage, messages.length, guestTag),
    threadParam,
  );
  if (infoReq.ok) {
    await rememberMessageMap(infoReq.result.message_id, senderKey);
  }

  let deliveredAny = false;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const isLast = i === messages.length - 1;
    const extra = {
      ...threadParam,
      ...(isLast ? { reply_markup: adminMessageKeyboard(senderKey, isBlocked) } : {}),
    };

    const copyReq = await copyMessage({
      chat_id: forwardChatId,
      from_chat_id: msg.chat.id,
      message_id: msg.message_id,
      ...extra,
    });

    if (copyReq.ok) {
      deliveredAny = true;
      if (copyReq.result?.message_id && copyReq.result.message_id > 0) {
        await rememberMessageMap(copyReq.result.message_id, senderKey);
        // 最后一条带管理键盘，记录位置供联动刷新
        if (isLast) {
          await rememberKeyboardMessage(senderKey, forwardChatId, copyReq.result.message_id);
        }
      }
      continue;
    }

    const forwardReq = await forwardMessage({
      chat_id: forwardChatId,
      from_chat_id: msg.chat.id,
      message_id: msg.message_id,
      ...threadParam,
    });

    if (forwardReq.ok) {
      deliveredAny = true;
      if (forwardReq.result?.message_id && forwardReq.result.message_id > 0) {
        await rememberMessageMap(forwardReq.result.message_id, senderKey);
        if (isLast) {
          await rememberKeyboardMessage(senderKey, forwardChatId, forwardReq.result.message_id);
        }
      }
      continue;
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

  if (deliveredAny) {
    await handleGuestDelivered(firstMessage, config);
  }
}

export async function handleGuestDelivered(message, config = null) {
  if (!config) config = await getRuntimeConfig();
  const senderKey = getSenderKey(message);
  const sourceChatId = String(message.chat.id);

  if (config.away_mode) {
    const awayMsg = config.away_message || '人偶现在外出中，稍后会尽快回复您的留言喵。';
    await sendCooldownPlainText(sourceChatId, `away-notice-${senderKey}`, awayMsg, 1800000); // 30 minutes cooldown
  }

  await sendCooldownPlainText(
    sourceChatId,
    `deliver-ack-${senderKey}`,
    '留言已经交给管理人啦，人偶会乖乖等回信喵。',
    config.user_ack_cooldown_ms,
  );
  await handleNotify(message, config);
}

export async function handleNotify(message, config = null) {
  if (!config) config = await getRuntimeConfig();
  const senderKey = getSenderKey(message);
  const alertChatId = config.alert_chat_id || getAdminUid();
  if (!alertChatId) return;

  const extra = config.alert_thread_id ? { message_thread_id: config.alert_thread_id } : {};

  if (!config.enable_notify) return;

  const lastMsgTime = Number(await kvGetText(`lastmsg-${senderKey}`, '0'));
  if (!lastMsgTime || Date.now() - lastMsgTime > NOTIFY_INTERVAL) {
    // 提醒节流键自带过期（覆盖提醒间隔余量），避免无限累积
    await kvPutText(`lastmsg-${senderKey}`, String(Date.now()), { expirationTtl: 25 * 3600 });
    const notification = await fetchNotificationText(DEFAULT_NOTIFICATION);
    return sendMarkdown(alertChatId, notification, extra);
  }
}

// 兜底清理：内联延迟等待被 Worker 生命周期中断时，遗留的待处理消息由 scheduled 触发补发
export async function flushStalePendingBatches(config = null) {
  if (!config) config = await getRuntimeConfig();
  const staleAfterMs = (Math.max(config.delay_seconds || 0, MAX_INLINE_DELAY_SECONDS) + 10) * 1000;
  const keys = await kvList('pending-msgs-', 500);
  if (!keys.length) return;

  // 按发送者聚合，key 名不参与身份解析
  const loaded = await Promise.all(keys.map(async (k) => ({ key: k.name, msg: await kvGetJson(k.name, null) })));
  const groups = new Map();
  for (const item of loaded) {
    if (!item.msg?.message_id) continue;
    const senderKey = getSenderKey(item.msg);
    if (!groups.has(senderKey)) groups.set(senderKey, []);
    groups.get(senderKey).push(item);
  }

  for (const [senderKey, items] of groups) {
    const oldestMs = Math.min(...items.map((it) => (it.msg.date ? Number(it.msg.date) * 1000 : Date.now())));
    if (Date.now() - oldestMs < staleAfterMs) continue;

    // token 为空也要兜底：处理方可能在「写完消息 key、还没写 token」
    // 或「认领已过期」时崩溃，此时消息 key 还在 KV 里
    const tokenState = await kvGetJson(pendingTokenKey(senderKey), null);
    if (tokenState?.startsWith('claim:')) {
      const claimedAt = Number(tokenState.split(':')[1]) || 0;
      if (Date.now() - claimedAt < CLAIM_STALE_MS) continue; // 认领方仍在处理
    }

    await flushPendingBatch(senderKey, config);
  }
}
