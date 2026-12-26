// ==============================================================================
// src/admin.js - 管理指令、回调按钮路由与客人管理
// ==============================================================================

import { getAdminUid, getTimezone, asArray } from './config.js';
import { invalidateMemoryCache } from './memory-cache.js';
import {
  kvGetJson,
  kvPutJson,
  cachedKvGetJson,
  cachedKvPutJson,
  sendCooldownPlainText,
  flushNoticeMessages,
  getRuntimeConfig,
} from './cache.js';
import {
  sendMarkdown,
  sendPlainText,
  copyMessage,
  deleteMessage,
  editMessageReplyMarkup,
  toast,
} from './telegram.js';
import {
  escapeMarkdown,
  mdLine,
  getCommandArgs,
  buildUserName,
  revokeReplyKeyboard,
  resolveTargetGuestId,
  adminMessageKeyboard,
  formatBlockedSnapshot,
} from './format.js';
import { isUserBlocked, setUserBlocked, getKeywordRules, getBlockedSnapshot } from './moderation.js';
import { getMappedGuestId, releaseBlockedMessages } from './pipeline.js';
import { sendSettingPanel, handleSettingCallback } from './panel.js';

async function rememberForceReplyPrompt(promptMessageId, guestChatId) {
  return kvPutJson(`force-reply-${promptMessageId}`, {
    guestChatId: String(guestChatId),
    createdAt: Date.now(),
  }, { expirationTtl: 3600 });
}

async function clearForceReplyPrompt(promptMessageId) {
  return kvPutJson(`force-reply-${promptMessageId}`, null, { expirationTtl: 60 });
}

async function clearRepliedPrompt(message) {
  const promptId = message.reply_to_message?.message_id;
  if (!promptId) return;
  const record = await kvGetJson(`force-reply-${promptId}`, null);
  if (!record) return;
  const chatId = message.chat?.id;
  if (chatId) {
    await deleteMessage({ chat_id: chatId, message_id: promptId });
  }
  await clearForceReplyPrompt(promptId);
}

function getReplyContext(message) {
  const chatId = message?.chat?.id;
  const threadId = message?.message_thread_id;
  const extra = {
    reply_parameters: {
      message_id: message?.message_id,
      allow_sending_without_reply: true,
    },
    ...(threadId ? { message_thread_id: threadId } : {}),
  };
  return { chatId, extra };
}

// 记录最近一次转达，供「撤回最近回复」按钮使用
async function rememberAdminReply(guestChatId, message, sentMessageId) {
  return kvPutJson(`last-reply-${guestChatId}`, {
    chatId: String(guestChatId),
    messageId: sentMessageId,
    adminMessageId: message.message_id,
    createdAt: Date.now(),
  });
}

// 管理指令查表路由：新增指令只需登记一行，ADMIN_COMMANDS 自动同步
const ADMIN_COMMAND_HANDLERS = {
  '/help': ({ chatId, extra }) => sendAdminHelp(chatId, extra),
  '/panel': ({ chatId, extra }) => sendSettingPanel(chatId, 'main', extra),
  '/config': ({ chatId, extra }) => sendSettingPanel(chatId, 'main', extra),
  '/keywords': ({ chatId, extra }) => listKeywords(chatId, extra),
  '/addkeyword': ({ message }) => addKeyword(message),
  '/delkeyword': ({ message }) => deleteKeyword(message),
  '/block': ({ message }) => runBlockCommand(message, 'block'),
  '/unblock': ({ message }) => runBlockCommand(message, 'unblock'),
  '/checkblock': ({ message }) => runBlockCommand(message, 'checkblock'),
};

export const ADMIN_COMMANDS = new Set(Object.keys(ADMIN_COMMAND_HANDLERS));

export async function handleAdminMessage(message, command) {
  const { chatId, extra } = getReplyContext(message);
  if (!chatId) return;

  const handler = ADMIN_COMMAND_HANDLERS[command];
  if (handler) return handler({ message, chatId, extra });

  const guestChatId = await getMappedGuestId(message);
  if (!guestChatId) {
    return sendAdminHelp(chatId, extra, '请先回复一条人偶转来的留言，或发送管理命令。');
  }

  const copied = await copyMessage({
    chat_id: guestChatId,
    from_chat_id: message.chat.id,
    message_id: message.message_id,
  });

  if (copied.ok) {
    await rememberAdminReply(guestChatId, message, copied.result.message_id);
    await clearRepliedPrompt(message);
    return sendMarkdown(chatId, escapeMarkdown(`人偶已经转达给 UID:${guestChatId} 了喵`), {
      ...extra,
      reply_markup: revokeReplyKeyboard(guestChatId, copied.result.message_id),
    });
  }

  await clearRepliedPrompt(message);
  return sendMarkdown(chatId, escapeMarkdown(`转达失败：${copied.description || 'Unknown error'}`), extra);
}

export async function handleGuestAdminCommand(message, command) {
  const chatId = String(message.chat.id);
  const adminUid = getAdminUid();
  const config = await getRuntimeConfig();
  await flushNoticeMessages(chatId, config);
  if (adminUid) {
    await sendMarkdown(
      adminUid,
      [
        '*客人误触管理指令*',
        mdLine('指令', command),
        mdLine('用户ID', chatId),
        mdLine('客人', buildUserName(message.from || {})),
      ].join('\n'),
    );
  }
  return sendCooldownPlainText(
    chatId,
    `warn-admin-cmd-${chatId}`,
    '这个指令是人偶管理人用的喵，请直接发送你想留言的内容即可。',
    config.command_warning_cooldown_ms,
    chatId,
  );
}

async function extractGuestIdFromCallback(callbackQuery) {
  const data = String(callbackQuery?.data || '');
  const parts = data.split(':');
  if (parts.length >= 2) {
    const candidate = parts[parts.length - 1];
    if (/^-?\d+$/.test(candidate)) {
      return candidate;
    }
  }
  return getMappedGuestId(callbackQuery?.message);
}

// 回调前置：解析目标客人，失败时弹提示并返回 null
async function resolveGuestIdOrToast(callbackQuery, notice = '找不到这条留言对应的客人喵。') {
  const guestChatId = await extractGuestIdFromCallback(callbackQuery);
  if (guestChatId) return guestChatId;
  await toast(callbackQuery, notice, true);
  return null;
}

// 屏蔽类操作的共用核心：改状态并返回统一文案（命令与面板按钮共用）
async function applyBlockAction(action, guestChatId) {
  if (action === 'checkblock') {
    const blocked = await isUserBlocked(guestChatId);
    return `UID:${guestChatId} 当前状态：${blocked ? '已静音' : '正常'}`;
  }
  const blocked = action === 'block';
  await setUserBlocked(guestChatId, blocked);
  return blocked
    ? `已将 UID:${guestChatId} 放入静音抽屉喵`
    : `已将 UID:${guestChatId} 从静音抽屉取出喵`;
}

async function handleViewSnapshot({ callbackQuery, args, chatId, extra }) {
  const snapshot = await getBlockedSnapshot(args[0]);
  if (!snapshot) {
    return toast(callbackQuery, '快照已过期或不存在喵。', true);
  }
  await sendPlainText(chatId, formatBlockedSnapshot(snapshot, getTimezone()), extra);
  return toast(callbackQuery, '原文已发送喵。');
}

async function handleReleaseSnapshot({ callbackQuery, args }) {
  const snapshotId = args[0];
  const snapshot = await getBlockedSnapshot(snapshotId);
  if (!snapshot) {
    return toast(callbackQuery, '快照已过期或不存在喵。', true);
  }
  if (snapshot.released) {
    return toast(callbackQuery, '这条留言已经放行过了喵。', true);
  }
  const config = await getRuntimeConfig();
  const result = await releaseBlockedMessages(snapshot, config);
  if (!result.ok) {
    return toast(
      callbackQuery,
      result.reason === 'no-forward-chat' ? '未配置转发会话，无法放行喵。' : '原消息已不可用，放行失败喵。',
      true,
    );
  }
  snapshot.released = true;
  const remaining = Math.max(60, Math.ceil(((snapshot.expiresAt || Date.now() + 7 * 24 * 3600 * 1000) - Date.now()) / 1000));
  await kvPutJson(`blocked-msg-${snapshotId}`, snapshot, { expirationTtl: remaining });
  return toast(callbackQuery, '已放行转达给管理人喵。');
}

async function handleReplyCallback({ callbackQuery, chatId, extra }) {
  const guestChatId = await resolveGuestIdOrToast(callbackQuery, '找不到对应的客人喵，请直接回复原留言。');
  if (!guestChatId) return;
  const prompt = await sendMarkdown(
    chatId,
    `请回复这条消息，人偶会转达给 UID:${guestChatId} 喵。`,
    {
      ...extra,
      reply_markup: { force_reply: true, selective: true },
    },
  );
  if (prompt.ok) {
    await rememberForceReplyPrompt(prompt.result.message_id, guestChatId);
  }
  return toast(callbackQuery, '提示消息已发出，直接回复它就能转达喵。');
}

// 状态化屏蔽切换（转达键盘）：点击翻转状态并原地刷新按钮，不另发确认消息
async function handleBlockToggleCallback({ callbackQuery, chatId }) {
  const guestChatId = await resolveGuestIdOrToast(callbackQuery);
  if (!guestChatId) return;
  const next = !(await isUserBlocked(guestChatId));
  const note = await applyBlockAction(next ? 'block' : 'unblock', guestChatId);
  if (callbackQuery.message?.message_id) {
    await editMessageReplyMarkup({
      chat_id: chatId,
      message_id: callbackQuery.message.message_id,
      reply_markup: adminMessageKeyboard(guestChatId, next),
    });
  }
  return toast(callbackQuery, note);
}

async function handleBlockCommandCallback({ callbackQuery, action, chatId, extra }) {
  const guestChatId = await resolveGuestIdOrToast(callbackQuery);
  if (!guestChatId) return;
  const note = await applyBlockAction(action, guestChatId);
  if (action === 'checkblock') {
    return toast(callbackQuery, note, true);
  }
  await sendMarkdown(chatId, escapeMarkdown(note), extra);
  return toast(callbackQuery, note);
}

async function handleRevokeLastCallback({ callbackQuery, chatId, extra }) {
  const guestChatId = await resolveGuestIdOrToast(callbackQuery);
  if (!guestChatId) return;
  const lastReply = await kvGetJson(`last-reply-${guestChatId}`, null);
  if (!lastReply?.messageId) {
    return toast(callbackQuery, '没有找到可撤回的回复喵。', true);
  }
  const result = await deleteMessage({
    chat_id: guestChatId,
    message_id: lastReply.messageId,
  });
  if (!result.ok) {
    return toast(callbackQuery, `撤回失败：${result.description || 'Unknown error'}`, true);
  }
  await kvPutJson(`last-reply-${guestChatId}`, null, { expirationTtl: 60 });
  await toast(callbackQuery, '已成功撤回转达的消息。');
  return sendMarkdown(chatId, escapeMarkdown(`已帮管理人撤回发给 UID:${guestChatId} 的上一条消息喵`), extra);
}

async function handleRevokeCallback(ctx) {
  if (ctx.args[0] === 'last') return handleRevokeLastCallback(ctx);
  const { callbackQuery, args, chatId, adminMessageId } = ctx;
  const [targetChatId, targetMsgId] = args;
  const result = await deleteMessage({
    chat_id: targetChatId,
    message_id: targetMsgId,
  });
  if (result.ok) {
    await deleteMessage({ chat_id: chatId, message_id: adminMessageId });
    return toast(callbackQuery, '已成功撤回此条消息。');
  }
  return toast(callbackQuery, `撤回失败：${result.description || 'Unknown error'}`, true);
}

// 回调按钮查表路由：按 callback_data 冒号前的 action 分发
const CALLBACK_HANDLERS = {
  bview: handleViewSnapshot,
  brelease: handleReleaseSnapshot,
  reply: handleReplyCallback,
  blocktoggle: handleBlockToggleCallback,
  block: handleBlockCommandCallback,
  unblock: handleBlockCommandCallback,
  checkblock: handleBlockCommandCallback,
  revoke: handleRevokeCallback,
};

export async function onCallbackQuery(callbackQuery) {
  const fromId = String(callbackQuery.from?.id || '');
  const adminUid = getAdminUid();
  const chatId = callbackQuery.message?.chat?.id || adminUid;
  const threadId = callbackQuery.message?.message_thread_id;
  const extra = threadId ? { message_thread_id: threadId } : {};

  if (!adminUid || fromId !== adminUid) {
    return toast(callbackQuery, '这是管理人专用按钮喵。');
  }

  const data = callbackQuery.data || '';
  if (data.startsWith('setting:')) {
    return handleSettingCallback(callbackQuery);
  }

  const [action, ...args] = data.split(':');
  const handler = CALLBACK_HANDLERS[action];
  if (!handler) return toast(callbackQuery);
  return handler({
    callbackQuery,
    data,
    action,
    args,
    chatId,
    extra,
    adminMessageId: callbackQuery.message?.message_id,
  });
}

// 指令改状态后同步刷新该客人最新转达消息上的管理键盘
// （Telegram 限制消息仅 48 小时内可编辑，更旧的会失败，静默忽略不影响指令本身）
async function refreshGuestKeyboard(senderKey) {
  const kb = await kvGetJson(`kb-msg-${senderKey}`, null);
  if (!kb?.messageId) return;
  const blocked = await isUserBlocked(senderKey);
  await editMessageReplyMarkup({
    chat_id: kb.chatId,
    message_id: kb.messageId,
    reply_markup: adminMessageKeyboard(senderKey, Boolean(blocked)),
  });
}

// /block、/unblock、/checkblock 共用流程：解析目标 → 执行 → 回执
async function runBlockCommand(message, action) {
  const { chatId, extra } = getReplyContext(message);
  if (!chatId) return;

  const mappedGuestId = await getMappedGuestId(message);
  const guestChatId = resolveTargetGuestId(message, mappedGuestId);
  if (!guestChatId) {
    return sendAdminHelp(chatId, extra, `用法：回复一条客人的留言发送 /${action}，或直接发送 \`/${action} 用户ID\`。`);
  }

  const note = await applyBlockAction(action, guestChatId);
  if (action !== 'checkblock') {
    await refreshGuestKeyboard(guestChatId);
  }
  return sendMarkdown(chatId, escapeMarkdown(note), extra);
}

async function sendAdminHelp(chatId, extra = {}, prefix = '') {
  const lines = [
    prefix ? `*${escapeMarkdown(prefix)}*\n` : '',
    '*人偶管理手册*',
    '• 直接回复转达的留言即可回信给对应客人',
    '• 发送 `/panel` 或 `/config` 可打开交互式控制面板',
    '• 发送 `/block [UID]` 可将客人加入静音抽屉',
    '• 发送 `/unblock [UID]` 可移出静音抽屉',
    '• 发送 `/checkblock [UID]` 可检查是否在静音抽屉',
    '• 发送 `/keywords` 可查看当前拦截规则与正则表达式',
    '• 发送 `/addkeyword <词或/正则/i>` 可添加屏蔽规则',
    '• 发送 `/delkeyword <规则>` 可删除屏蔽规则',
  ].filter(Boolean);

  return sendMarkdown(chatId, lines.join('\n'), extra);
}

async function listKeywords(chatId, extra = {}) {
  const rules = await getKeywordRules();
  if (!rules.length) {
    return sendMarkdown(chatId, '目前还没有配置敏感词屏蔽规则喵。', extra);
  }
  const lines = rules.map((k) => `\\- \`${escapeMarkdown(k.raw || k)}\``);
  return sendMarkdown(chatId, ['*当前生效的拦截规则清单*', ...lines].join('\n'), extra);
}

async function addKeyword(message) {
  const { chatId, extra } = getReplyContext(message);
  if (!chatId) return;

  const rawArg = getCommandArgs(message).trim();
  if (!rawArg) {
    return sendMarkdown(chatId, '用法：`/addkeyword 违规词` 或 `/addkeyword /正则/i`', extra);
  }

  if (rawArg.startsWith('/') && rawArg.lastIndexOf('/') > 0) {
    const match = rawArg.match(/^\/(.+)\/([a-z]*)$/i);
    if (match) {
      try {
        new RegExp(match[1], match[2]);
      } catch (err) {
        return sendMarkdown(chatId, escapeMarkdown(`正则表达式语法错误: ${err.message}`), extra);
      }
    }
  }

  const current = asArray(await cachedKvGetJson('keyword-rules', 120000, []));
  if (current.includes(rawArg)) {
    return sendMarkdown(chatId, escapeMarkdown(`规则「${rawArg}」已经在清单里了喵`), extra);
  }

  const updated = [...current, rawArg];
  await cachedKvPutJson('keyword-rules', updated, 3600000);
  invalidateMemoryCache('merged-keyword-rules');
  return sendMarkdown(chatId, escapeMarkdown(`已成功添加拦截规则「${rawArg}」喵！`), extra);
}

async function deleteKeyword(message) {
  const { chatId, extra } = getReplyContext(message);
  if (!chatId) return;

  const rawArg = getCommandArgs(message).trim();
  if (!rawArg) {
    return sendMarkdown(chatId, '用法：`/delkeyword 规则名称`', extra);
  }

  const current = asArray(await cachedKvGetJson('keyword-rules', 120000, []));
  const index = current.indexOf(rawArg);
  if (index === -1) {
    return sendMarkdown(chatId, escapeMarkdown(`在自定义清单里没有找到规则「${rawArg}」喵`), extra);
  }

  current.splice(index, 1);
  await cachedKvPutJson('keyword-rules', current, 3600000);
  invalidateMemoryCache('merged-keyword-rules');
  return sendMarkdown(chatId, escapeMarkdown(`已将规则「${rawArg}」从清单中移除喵`), extra);
}
