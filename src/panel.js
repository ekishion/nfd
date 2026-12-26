// ==============================================================================
// src/panel.js - 多页交互式设置控制面板
// ==============================================================================

import {
  getRuntimeConfig,
  updateRuntimeConfig,
} from './cache.js';
import { invalidateMemoryCache } from './memory-cache.js';
import {
  sendMarkdown,
  editMessageText,
  deleteMessage,
  toast,
} from './telegram.js';

// 在候选值列表中轮转：当前值不在列表时从头开始
function cycleValue(values, current) {
  return values[(values.indexOf(current) + 1) % values.length];
}

// 秒数的人类可读展示（不足一天按小时计）
function ttlLabel(seconds) {
  return seconds < 86400 ? `${seconds / 3600} 小时` : `${seconds / 86400} 天`;
}

function onOffMd(val) {
  return val ? '\\[ON\\]' : '\\[OFF\\]';
}

function btnLabel(name, val) {
  return `${name}: ${val ? 'ON' : 'OFF'}`;
}

const PAGE_ALIASES = {
  moderation: 'access',
  defense: 'security',
};

const KEY_PAGES = {
  req_username: 'access',
  req_photo: 'access',
  req_bio: 'access',
  block_bio_links: 'access',
  screen_bio: 'content',
  screen_nickname: 'content',
  auto_block: 'content',
  violation_limit: 'content',
  keyword_violation_ttl_seconds: 'content',
  notice_admin: 'content',
  notice_user: 'content',
  aggregate_messages: 'forwarding',
  aggregate_window_seconds: 'forwarding',
  auto_delete_notice: 'forwarding',
  user_ack_cooldown_ms: 'forwarding',
  flood_protect: 'security',
  flood_limit: 'security',
  flood_window_seconds: 'security',
  flood_mute_seconds: 'security',
  command_warning_cooldown_ms: 'security',
  block_executables: 'security',
};

// 各页面渲染定义：name 标题、back 返回目标（空为根页面）、lines/rows 为数据驱动内容
const PANEL_PAGES = {
  main: {
    name: '主菜单',
    back: null,
    lines: () => [
      '请选择要配置的二级功能模块：',
      '1\\. *访客门槛设置* \\- 用户名、头像、简介必填与外链拦截',
      '2\\. *内容审查设置* \\- 敏感词库、简介审查、昵称审查与拉黑阈值',
      '3\\. *转发通知设置* \\- 短时聚合、自动删除提示与回执冷却',
      '4\\. *频控安全设置* \\- 防刷频控、静音时长与危险文件',
    ],
    rows: () => [
      [
        { text: '1. 访客门槛设置', callback_data: 'setting:page:access' },
        { text: '2. 内容审查设置', callback_data: 'setting:page:content' },
      ],
      [
        { text: '3. 转发通知设置', callback_data: 'setting:page:forwarding' },
        { text: '4. 频控安全设置', callback_data: 'setting:page:security' },
      ],
    ],
  },
  access: {
    name: '访客门槛设置',
    back: 'main',
    lines: (config) => [
      `• *要求设置用户名:* ${onOffMd(config.req_username)}`,
      `• *要求设置个人头像:* ${onOffMd(config.req_photo)}`,
      `• *要求设置个人简介:* ${onOffMd(config.req_bio)}`,
      `• *拦截简介引流外链:* ${onOffMd(config.block_bio_links)}`,
      '',
      '_点击下方按钮可直接切换状态：_',
    ],
    rows: (config) => [
      [
        { text: btnLabel('用户名必填', config.req_username), callback_data: 'setting:toggle:req_username' },
        { text: btnLabel('头像必填', config.req_photo), callback_data: 'setting:toggle:req_photo' },
      ],
      [
        { text: btnLabel('简介必填', config.req_bio), callback_data: 'setting:toggle:req_bio' },
        { text: btnLabel('简介外链', config.block_bio_links), callback_data: 'setting:toggle:block_bio_links' },
      ],
    ],
  },
  content: {
    name: '内容审查设置',
    back: 'main',
    lines: (config) => [
      `• *个人简介审查:* ${onOffMd(config.screen_bio !== false)}`,
      `• *昵称与用户名审查:* ${onOffMd(config.screen_nickname !== false)}`,
      `• *敏感词多次自动拉黑:* ${onOffMd(config.auto_block)}`,
      `• *敏感词拉黑阈值:* \`${config.violation_limit} 次\``,
      `• *违规计数窗口:* \`${ttlLabel(config.keyword_violation_ttl_seconds)}\``,
      `• *敏感词通报管理:* ${onOffMd(config.notice_admin)}`,
      `• *敏感词提示客人:* ${onOffMd(config.notice_user)}`,
      '',
      '_点击下方按钮可切换状态或调节阈值：_',
    ],
    rows: (config) => [
      [
        { text: btnLabel('简介审查', config.screen_bio !== false), callback_data: 'setting:toggle:screen_bio' },
        { text: btnLabel('昵称审查', config.screen_nickname !== false), callback_data: 'setting:toggle:screen_nickname' },
      ],
      [
        { text: btnLabel('自动拉黑', config.auto_block), callback_data: 'setting:toggle:auto_block' },
        { text: `阈值: ${config.violation_limit}次`, callback_data: 'setting:cycle:violation_limit' },
      ],
      [
        { text: btnLabel('通报管理', config.notice_admin), callback_data: 'setting:toggle:notice_admin' },
        { text: btnLabel('提示客人', config.notice_user), callback_data: 'setting:toggle:notice_user' },
      ],
      [
        { text: `违规窗口: ${ttlLabel(config.keyword_violation_ttl_seconds)}`, callback_data: 'setting:cycle:keyword_violation_ttl_seconds' },
      ],
    ],
  },
  forwarding: {
    name: '转发通知设置',
    back: 'main',
    lines: (config) => [
      `• *短时消息聚合:* ${onOffMd(config.aggregate_messages !== false)}`,
      `• *聚合窗口:* \`${config.aggregate_window_seconds} 秒\``,
      `• *自动删除客人提示:* ${onOffMd(config.auto_delete_notice !== false)}`,
      `• *留言回执冷却:* \`${config.user_ack_cooldown_ms / 1000} 秒\``,
      '',
      '_点击下方按钮可切换开关或调节参数：_',
    ],
    rows: (config) => [
      [
        { text: btnLabel('消息聚合', config.aggregate_messages !== false), callback_data: 'setting:toggle:aggregate_messages' },
        { text: `聚合窗口: ${config.aggregate_window_seconds}s`, callback_data: 'setting:cycle:aggregate_window_seconds' },
      ],
      [
        { text: btnLabel('自动删除提示', config.auto_delete_notice !== false), callback_data: 'setting:toggle:auto_delete_notice' },
        { text: `回执冷却: ${config.user_ack_cooldown_ms / 1000}s`, callback_data: 'setting:cycle:user_ack_cooldown_ms' },
      ],
    ],
  },
  security: {
    name: '频控安全设置',
    back: 'main',
    lines: (config) => [
      `• *短时防刷频控:* ${onOffMd(config.flood_protect)}`,
      `• *频控条数阈值:* \`${config.flood_limit} 条 / ${config.flood_window_seconds}秒\``,
      `• *频控静音时长:* \`${config.flood_mute_seconds} 秒\``,
      `• *拦截提示冷却:* \`${config.command_warning_cooldown_ms / 1000} 秒\``,
      `• *拦截危险安装包/可执行文件:* ${onOffMd(config.block_executables)}`,
      '',
      '_点击下方按钮可调节频控参数或切换开关：_',
    ],
    rows: (config) => [
      [
        { text: btnLabel('防刷频控', config.flood_protect), callback_data: 'setting:toggle:flood_protect' },
        { text: `频控条数: ${config.flood_limit}条`, callback_data: 'setting:cycle:flood_limit' },
      ],
      [
        { text: `窗口时长: ${config.flood_window_seconds}s`, callback_data: 'setting:cycle:flood_window_seconds' },
        { text: `静音时长: ${config.flood_mute_seconds}s`, callback_data: 'setting:cycle:flood_mute_seconds' },
      ],
      [
        { text: btnLabel('危险文件', config.block_executables), callback_data: 'setting:toggle:block_executables' },
        { text: `提示冷却: ${config.command_warning_cooldown_ms / 1000}s`, callback_data: 'setting:cycle:command_warning_cooldown_ms' },
      ],
    ],
  },
};

function resolvePage(rawPage) {
  const page = PAGE_ALIASES[rawPage] || rawPage;
  return PANEL_PAGES[page] ? page : 'main';
}

function getPageForKey(key) {
  return KEY_PAGES[key] || 'main';
}

function buildSettingPanel(config, rawPage = 'main') {
  const page = resolvePage(rawPage);
  const pageDef = PANEL_PAGES[page];
  const lines = [`*控制面板 \\- ${pageDef.name}*`, '', ...pageDef.lines(config)];

  const footerRow = pageDef.back
    ? [
        { text: '< 返回主菜单', callback_data: `setting:page:${pageDef.back}` },
        { text: '刷新', callback_data: `setting:refresh:${page}` },
        { text: '关闭', callback_data: 'setting:close' },
      ]
    : [
        { text: '刷新面板', callback_data: 'setting:refresh:main' },
        { text: '关闭面板', callback_data: 'setting:close' },
      ];

  return {
    text: lines.join('\n'),
    keyboard: {
      inline_keyboard: [...pageDef.rows(config), footerRow],
    },
  };
}

export async function sendSettingPanel(chatId, page = 'main', extra = {}) {
  const config = await getRuntimeConfig();
  const { text, keyboard } = buildSettingPanel(config, page);
  return sendMarkdown(chatId, text, { reply_markup: keyboard, ...extra });
}

// 轮播项定义：values 可选值、fallback 缺省值、toast 提示文案
const CYCLE_SPECS = {
  violation_limit: {
    values: [1, 2, 3, 5],
    fallback: 3,
    toast: (v) => `拉黑阈值调整为: ${v} 次`,
  },
  aggregate_window_seconds: {
    values: [5, 10, 15, 30],
    fallback: 30,
    toast: (v) => `聚合窗口调整为: ${v} 秒`,
  },
  flood_limit: {
    values: [3, 5, 8, 10],
    fallback: 5,
    toast: (v, config) => `频控条数调整为: ${v} 条 / ${config.flood_window_seconds || 10}s`,
  },
  flood_window_seconds: {
    values: [5, 10, 15, 30],
    fallback: 10,
    toast: (v) => `频控窗口调整为: ${v} 秒`,
  },
  flood_mute_seconds: {
    values: [30, 60, 120, 300],
    fallback: 60,
    toast: (v) => `频控静音时长调整为: ${v} 秒`,
  },
  user_ack_cooldown_ms: {
    values: [10000, 30000, 60000, 120000],
    fallback: 30000,
    toast: (v) => `回执冷却调整为: ${v / 1000} 秒`,
  },
  command_warning_cooldown_ms: {
    values: [30000, 60000, 120000, 300000],
    fallback: 60000,
    toast: (v) => `提示冷却调整为: ${v / 1000} 秒`,
  },
  keyword_violation_ttl_seconds: {
    values: [3600, 86400, 259200, 604800],
    fallback: 86400,
    toast: (v) => `违规计数窗口调整为: ${ttlLabel(v)}`,
  },
};

// 面板回调动作查表：返回 null 表示已自行应答，否则返回 { page, toast, alert } 继续渲染面板
const SETTING_ACTIONS = {
  close: async ({ callbackQuery, chatId, messageId }) => {
    if (messageId && chatId) {
      await deleteMessage({ chat_id: chatId, message_id: messageId });
    }
    await toast(callbackQuery, '已关闭控制面板');
    return null;
  },
  page: ({ key }) => {
    const page = resolvePage(key);
    return { page, toast: `已切换至 ${PANEL_PAGES[page].name}` };
  },
  refresh: ({ key }) => {
    invalidateMemoryCache('runtime-config');
    const page = resolvePage(key);
    return { page, toast: '已刷新当前配置' };
  },
  toggle: async ({ key }) => {
    const config = await getRuntimeConfig();
    const nextVal = !config[key];
    await updateRuntimeConfig({ [key]: nextVal });
    return {
      page: getPageForKey(key),
      toast: `已${nextVal ? '开启 [ON]' : '关闭 [OFF]'}`,
    };
  },
  cycle: async ({ key }) => {
    const config = await getRuntimeConfig();
    const spec = CYCLE_SPECS[key];
    if (!spec) return { page: getPageForKey(key), toast: '已更新设置' };
    const nextVal = cycleValue(spec.values, config[key] ?? spec.fallback);
    await updateRuntimeConfig({ [key]: nextVal });
    return {
      page: getPageForKey(key),
      toast: spec.toast(nextVal, config),
    };
  },
};

export async function handleSettingCallback(callbackQuery) {
  const chatId = callbackQuery.message?.chat?.id;
  const messageId = callbackQuery.message?.message_id;
  const [, action, key] = (callbackQuery.data || '').split(':');

  const handler = SETTING_ACTIONS[action];
  const outcome = handler
    ? await handler({ callbackQuery, key, chatId, messageId })
    : { page: 'main', toast: '已更新设置' };
  if (!outcome) return;

  if (messageId && chatId) {
    const updatedConfig = await getRuntimeConfig();
    const { text, keyboard } = buildSettingPanel(updatedConfig, outcome.page);
    await editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text,
      reply_markup: keyboard,
    });
  }

  return toast(callbackQuery, outcome.toast, outcome.alert);
}
