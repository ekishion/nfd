// ==============================================================================
// src/forum.js - Auto Forum Topic Creation (可选功能模块)
// ENV_ENABLE_FORUM_TOPICS 开启时为每位新客人在论坛超级群内创建专属话题；
// 未配置时由 build.js 注入空实现、不参与打包（详见 build.js FEATURE_MODULES）
// ==============================================================================

import { getGuestTopicId, setGuestTopicId, clearGuestTopicMapping } from './cache.js';
import { createForumTopic } from './telegram.js';
import { buildUserName } from './format.js';

async function createTopicForGuest(firstMessage, senderKey, forwardChatId) {
  const senderName = buildUserName(firstMessage.from || {}) || firstMessage.chat?.title || '匿名来源';
  const topicName = `${senderName} (${senderKey})`.slice(0, 128);
  const createRes = await createForumTopic({
    chat_id: forwardChatId,
    name: topicName,
  });
  if (createRes.ok && createRes.result?.message_thread_id) {
    const topicId = createRes.result.message_thread_id;
    await setGuestTopicId(senderKey, topicId);
    return topicId;
  }
  return null;
}

// options.resetTopicId：旧话题已被删除时清理映射并强制重建
export async function resolveForumTopicThreadId(config, firstMessage, senderKey, forwardChatId, options = {}) {
  if (!config.enable_forum_topics || !forwardChatId.startsWith('-')) return null;

  if (options.resetTopicId) {
    await clearGuestTopicMapping(senderKey, options.resetTopicId);
  }
  let topicId = options.resetTopicId ? null : await getGuestTopicId(senderKey);
  if (!topicId) {
    topicId = await createTopicForGuest(firstMessage, senderKey, forwardChatId);
  }
  return topicId || null;
}
