// ==============================================================================
// src/notifiers/index.js - 外部通知统一分发器
// 聚合 ./notifiers/*.js 子适配器（PushDeer 与 ServerChan）
// ==============================================================================

import { getNotifyChannelsOnAlertOnly, getTimezone } from '../config.js';
import { buildNotificationContent } from './base.js';
import { pushdeerAdapter } from './pushdeer.js';
import { serverchanAdapter } from './serverchan.js';

// 单文件打包按需裁剪：未打包的适配器不会出现在作用域中，
// 用 typeof 守卫避免「仅配置一个通道」时引用未定义标识符导致崩溃
export const notificationProviders = {};
if (typeof pushdeerAdapter !== 'undefined' && pushdeerAdapter) {
  notificationProviders.pushdeer = pushdeerAdapter;
}
if (typeof serverchanAdapter !== 'undefined' && serverchanAdapter) {
  notificationProviders.serverchan = serverchanAdapter;
}

export { buildNotificationContent };

// 统一分发：并发推送到所有已启用的适配器
export async function dispatchNotification(event, payload = {}) {
  try {
    const onAlertOnly = getNotifyChannelsOnAlertOnly();
    if (onAlertOnly && event !== 'security_alert') {
      return;
    }

    const enabledAdapters = Object.entries(notificationProviders).filter(([, p]) => p.isEnabled());
    if (!enabledAdapters.length) {
      return;
    }

    const notice = buildNotificationContent(event, payload, getTimezone());

    const tasks = enabledAdapters.map(async ([key, provider]) => {
      try {
        await provider.send(notice);
      } catch (err) {
        console.error(JSON.stringify({ error: 'notify-provider-failed', provider: key, message: err.message }));
      }
    });

    await Promise.allSettled(tasks);
  } catch (err) {
    console.error(JSON.stringify({ error: 'dispatch-notification-failed', message: err.message }));
  }
}
