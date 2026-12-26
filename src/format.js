// ==============================================================================
// src/format.js - 纯格式化 / 解析 / 筛选辅助函数
// 无任何依赖（不碰 env/网络/KV），测试直接 import，打包为首个 base 模块
// ==============================================================================

// 关键词规则长度上限，防超长/回溯失控的正则拖垮 CPU
export const MAX_KEYWORD_RULE_LENGTH = 200;

// 统计按日分片共用的日期 key（支持按指定时区生成，默认 Asia/Shanghai，时区异常回退为 UTC）
export function getStatDateKey(now = new Date(), timeZone = 'Asia/Shanghai') {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone }).format(now);
  } catch {
    return utcDateKey(now);
  }
}

// 统计按日分片共用的 UTC 日期 key（如 2026-11-04）
export function utcDateKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function escapeMarkdown(value = '') {
  return String(value).replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
}

export function mdLine(label, value) {
  return `*${escapeMarkdown(label)}:* ${escapeMarkdown(value || '-')}`;
}

export function copyTextButton(text, copyText) {
  return {
    text,
    copy_text: { text: String(copyText) },
  };
}

export function getMessageText(message) {
  return message?.text || message?.caption || message?.poll?.question || message?.story?.caption || '';
}

// 建题/置顶/进退群等服务消息没有可转达的内容，copyMessage 也会被 Telegram 拒绝
// （建题服务消息带新话题的 message_thread_id，会被话题反查命中而误触发回传复制）
export function isServiceMessage(message) {
  if (!message) return false;
  return Boolean(
    message.forum_topic_created || message.forum_topic_edited || message.forum_topic_closed ||
    message.forum_topic_reopened || message.general_forum_topic_hidden || message.general_forum_topic_unhidden ||
    message.pinned_message || message.new_chat_members || message.left_chat_member ||
    message.group_chat_created || message.supergroup_chat_created || message.channel_chat_created ||
    message.migrate_to_chat_id || message.migrate_from_chat_id ||
    message.new_chat_title || message.new_chat_photo || message.delete_chat_photo ||
    message.video_chat_scheduled || message.video_chat_started || message.video_chat_ended ||
    message.video_chat_participants || message.user_shared || message.chat_shared ||
    message.giveaway_created || message.giveaway_winners || message.giveaway_completed,
  );
}

export function getMessageSearchableText(message) {
  if (!message) return '';
  const parts = [];
  const text = getMessageText(message);
  if (text) parts.push(text);

  if (Array.isArray(message?.poll?.options)) {
    for (const opt of message.poll.options) {
      if (opt.text) parts.push(opt.text);
    }
  }

  const from = message.from;
  if (from) {
    if (from.first_name) parts.push(from.first_name);
    if (from.last_name) parts.push(from.last_name);
    if (from.username) parts.push(`@${from.username}`);
  }

  if (message.sender_chat?.title) {
    parts.push(message.sender_chat.title);
  } else if (message.chat?.type && message.chat.type !== 'private' && message.chat.title) {
    parts.push(message.chat.title);
  }

  return parts.join(' ');
}

export function getCommand(message, botUsername = '') {
  const text = (message.text || '').trim();
  if (!text.startsWith('/')) return '';
  const firstToken = text.split(/\s+/)[0];
  const atIndex = firstToken.indexOf('@');
  if (atIndex !== -1) {
    const cmd = firstToken.slice(0, atIndex).toLowerCase();
    const targetBot = firstToken.slice(atIndex + 1).toLowerCase();
    if (botUsername && targetBot !== botUsername.toLowerCase()) {
      return '';
    }
    return cmd;
  }
  return firstToken.toLowerCase();
}

export function getCommandArgs(message) {
  const text = (message.text || '').trim();
  const firstSpace = text.search(/\s/);
  return firstSpace === -1 ? '' : text.slice(firstSpace).trim();
}

export function buildUserName(user = {}) {
  const nickname = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  if (nickname) return nickname;
  if (user.username) return `@${user.username}`;
  return String(user.id || '');
}

// 群聊 / 频道里所有成员共享同一个 chat.id，客人身份必须按实际发送者区分：
// 普通成员用 from.id；频道帖或匿名管理员（无 from）用 sender_chat.id；私聊退回 chat.id
export function getSenderKey(message) {
  if (message?.chat?.type && message.chat.type !== 'private') {
    if (message.from?.id) return String(message.from.id);
    if (message.sender_chat?.id) return String(message.sender_chat.id);
  }
  return String(message.chat.id);
}

export function formatStartMessage(template, user) {
  const username = escapeMarkdown(buildUserName(user));
  return template
    .replaceAll('{username}', username)
    .replaceAll('{id}', String(user.id || ''))
    .replaceAll('{name}', username)
    .replaceAll('{用户名}', username);
}

export function buildMessageInfo(message, count = 1, tag = '') {
  const user = message.from || {};
  // 频道帖等无发送者信息的场景回退到会话标题
  const senderName = buildUserName(user) || message.chat?.title || '匿名来源';
  const guestLabel = tag ? `${senderName} [${tag}]` : `${senderName} (${user.id || message.chat.id})`;
  const lines = [
    '*人偶收到新留言*',
    mdLine('客人', guestLabel),
  ];
  if (user.username) {
    lines.push(mdLine('用户名', `@${user.username}`));
  }
  if (tag) {
    lines.push(mdLine('备注', tag));
  }
  if (message.chat?.type && message.chat.type !== 'private') {
    lines.push(mdLine('来源会话', `${message.chat.title || message.chat.id} / ${message.chat.type}`));
  }
  if (count > 1) {
    lines.push(mdLine('连续留言', `${count} 条`));
  }
  return lines.join('\n');
}

export function formatGuestProfile(profile = {}, tag = '', blocked = false, violationCount = 0) {
  const firstSeenStr = profile?.firstSeen ? new Date(profile.firstSeen).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '-';
  const lastSeenStr = profile?.lastSeen ? new Date(profile.lastSeen).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '-';

  return [
    '*客人画像档案*',
    mdLine('用户ID', profile?.userId || profile?.chatId || '-'),
    mdLine('备注标签', tag || '无'),
    mdLine('昵称', profile?.name || profile?.firstName || '-'),
    mdLine('用户名', profile?.username ? `@${profile.username.replace(/^@/, '')}` : '-'),
    mdLine('个人简介', profile?.bio || '（无简介）'),
    mdLine('黑名单状态', blocked ? '已静音' : '正常'),
    mdLine('累计留言数', String(profile?.messageCount || 0)),
    mdLine('敏感词违规', String(violationCount || 0)),
    mdLine('首次留言', firstSeenStr),
    mdLine('最后活跃', lastSeenStr),
  ].join('\n');
}

const BLOCKED_KIND_LABELS = {
  photo: '图片',
  document: '文件',
  sticker: '贴纸',
  voice: '语音',
  video: '视频',
  animation: '动图',
  audio: '音频',
  poll: '投票',
  location: '位置',
  contact: '联系人',
};

// 被拦截留言快照的纯文本展示（不用 Markdown 解析，避免任意用户内容引发转义问题）
export function formatBlockedSnapshot(snapshot = {}, timeZone = 'Asia/Shanghai') {
  let blockedAt = '-';
  try {
    blockedAt = new Date(snapshot.blockedAt).toLocaleString('zh-CN', { timeZone });
  } catch {
    blockedAt = String(snapshot.blockedAt || '-');
  }

  const lines = [
    '被拦截留言原文',
    `触发规则: ${snapshot.rule || '-'}`,
    `客人: ${snapshot.senderName || '-'} (UID: ${snapshot.senderKey || '-'})`,
    `拦截时间: ${blockedAt}`,
    `违规次数: ${snapshot.violationCount || 0}`,
  ];

  const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  messages.forEach((msg, index) => {
    const kindLabel = BLOCKED_KIND_LABELS[msg.kind] || '文本';
    const fileName = msg.file_name ? ` (${msg.file_name})` : '';
    lines.push('', `第 ${index + 1} 条 [${kindLabel}]${fileName}:`, msg.text || '（无文本内容）');
  });

  if (snapshot.released) {
    lines.push('', '状态: 已放行转达');
  }

  const text = lines.join('\n');
  return text.length > 3800 ? `${text.slice(0, 3800)}\n...(内容过长已截断)` : text;
}

// 转达消息上的管理键盘：屏蔽按钮为状态化切换（展示当前状态，点击翻转并原地刷新）；
// 撤回复走每条回信确认消息自带的「撤回这条回复」按钮，此处不再提供
export function adminMessageKeyboard(guestChatId = '', blocked = false) {
  const suffix = guestChatId ? `:${guestChatId}` : '';
  const actionRow = [{ text: blocked ? '解除屏蔽' : '屏蔽', callback_data: `blocktoggle${suffix}` }];
  if (guestChatId) {
    actionRow.push(copyTextButton('复制客人 UID', guestChatId));
  }
  return {
    inline_keyboard: [
      [
        { text: '回复', callback_data: `reply${suffix}` },
        { text: '资料', callback_data: `info${suffix}` },
      ],
      actionRow,
    ],
  };
}

// 画像卡片键盘：与转达键盘同款状态化屏蔽切换
export function guestProfileKeyboard(guestChatId = '', blocked = false) {
  if (!guestChatId) return null;
  const suffix = `:${guestChatId}`;
  return {
    inline_keyboard: [
      [
        { text: '回复', callback_data: `reply${suffix}` },
        { text: blocked ? '解除屏蔽' : '屏蔽', callback_data: `cardtoggle${suffix}` },
      ],
      [
        copyTextButton('复制客人 UID', guestChatId),
      ],
    ],
  };
}

export function revokeReplyKeyboard(guestChatId, messageId) {
  return {
    inline_keyboard: [[
      { text: '撤回这条回复', callback_data: `revoke:${guestChatId}:${messageId}` },
    ]],
  };
}

// /clearkv 帮助面板与控制面板 KV 清理页共用的清理按钮
export function cleanKvKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '清理临时缓存', callback_data: 'setting:clean:cache' },
        { text: '清理运行统计', callback_data: 'setting:clean:stats' },
      ],
      [
        { text: '清理访客画像', callback_data: 'setting:clean:profiles' },
        { text: '清理消息映射', callback_data: 'setting:clean:maps' },
      ],
      [
        { text: '清空全部 KV 数据', callback_data: 'setting:clean:all_confirm' },
      ],
    ],
  };
}

export function isMessageNotModified(description) {
  return /message is not modified/i.test(String(description || ''));
}

// /block 等指令的目标解析：显式 UID 参数优先，否则回退回复映射
export function resolveTargetGuestId(message, mappedGuestId) {
  const args = getCommandArgs(message);
  if (args && /^\d+$/.test(args)) {
    return args;
  }
  return mappedGuestId;
}

export function normalizeMessageText(text = '') {
  if (!text || typeof text !== 'string') return '';
  return text
    .normalize('NFKC')
    // 去除零宽字符、不可见与方向控制符（常见绕过手段）
    .replace(/[\u200B-\u200F\uFEFF\u2060\u180E\u00AD]/g, '')
    // 连续空白归一
    .replace(/\s+/g, ' ')
    .trim();
}

// 在已归一化的文本上按规则表匹配：正则规则取首个命中切片，文本规则做小写包含。
// 纯函数，moderation.js 与测试共用同一实现
export function matchKeywordRules(normalizedText, rules) {
  const lowerNormalized = normalizedText.toLowerCase();
  for (const rule of rules) {
    if (rule.isRegex && rule.regex) {
      const match = normalizedText.match(rule.regex);
      if (match) {
        return {
          matched: true,
          rule: rule.raw,
          snippet: match[0],
        };
      }
    } else if (rule.text) {
      if (lowerNormalized.includes(rule.text)) {
        return {
          matched: true,
          rule: rule.raw,
          snippet: rule.raw,
        };
      }
    }
  }
  return null;
}

export function parseKeywordRule(rawRule) {
  const raw = String(rawRule || '').trim();
  if (!raw) return null;
  if (raw.length > MAX_KEYWORD_RULE_LENGTH) {
    console.error(JSON.stringify({ error: 'keyword-rule-too-long', length: raw.length, max: MAX_KEYWORD_RULE_LENGTH }));
    return null;
  }

  const regexMatch = raw.match(/^\/(.+)\/([a-z]*)$/i);
  if (regexMatch) {
    const [, pattern, flags] = regexMatch;
    try {
      const safeFlags = flags.includes('i') ? flags : `${flags}i`;
      const regex = new RegExp(pattern, safeFlags);
      return {
        raw,
        isRegex: true,
        regex,
      };
    } catch (err) {
      console.error(JSON.stringify({ error: 'invalid-regex-rule', raw, message: err.message }));
      return {
        raw,
        isRegex: false,
        text: raw.toLowerCase(),
      };
    }
  }

  return {
    raw,
    isRegex: false,
    text: raw.toLowerCase(),
  };
}

export function hasBioLinks(bio = '') {
  if (!bio || typeof bio !== 'string') return false;
  return /https?:\/\/|t\.me\/|telegram\.me\/|@([a-zA-Z0-9_]{4,})/i.test(bio);
}

export function isDangerousDocument(message) {
  const doc = message?.document;
  if (!doc || !doc.file_name) return false;
  const fileName = doc.file_name.toLowerCase();
  const dangerousExts = ['.exe', '.bat', '.apk', '.cmd', '.vbs', '.ps1', '.scr', '.sh', '.jar', '.msi', '.dll', '.pif'];
  return dangerousExts.some((ext) => fileName.endsWith(ext));
}
