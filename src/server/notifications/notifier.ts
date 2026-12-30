// Уведомления в Discord и Telegram.
//
// Принципы:
//  - отправка НИКОГДА не бросает исключений и не задерживает панель: уведомление — удобство, а не часть работы;
//  - настройки читаются при каждой отправке, поэтому изменение в «Настройках» действует сразу, без перезапуска;
//  - защита от «шторма»: одинаковое сообщение не чаще раза в минуту, всего не больше 20 сообщений в минуту
//    (приложение, которое падает каждую секунду, не должно завалить чат и не должно привести к блокировке вебхука);
//  - в Discord отключены упоминания (@everyone): название приложения не может «позвать» весь сервер;
//  - в Discord сообщение уходит карточкой (embed): цветная полоса по важности, заголовок, поля «Приложение», «Код выхода», «Компьютер» и время,
//    а не сплошным текстом. В Telegram то же самое — аккуратным многострочным текстом.

import type { ExitEvent, ProcessManager } from '../apps/process-manager.ts';
import type { Logger } from '../http/http-utils.ts';

export type AppFilterMode = 'all' | 'selected';

export interface NotificationSettings {
  discordWebhookUrl: string;
  telegramBotToken: string;
  telegramChatId: string;
  onAppCrash: boolean;
  onAppStart: boolean;
  onAgentLost: boolean;
  discordAppsMode?: AppFilterMode;
  discordAllowedApps?: string[];
  telegramAppsMode?: AppFilterMode;
  telegramAllowedApps?: string[];
}

export type NotificationKind = 'crash' | 'start' | 'agent' | 'task' | 'info';
/** Важность определяет цвет полосы карточки в Discord и значок в Telegram. */
export type NotificationLevel = 'good' | 'bad' | 'warn' | 'info';

export interface NotificationField { name: string; value: string; inline?: boolean }
/** Содержимое уведомления. Поля message нужны, когда есть что разложить по полочкам; иначе хватает title и description. */
export interface NotificationMessage {
  kind: NotificationKind;
  title: string;
  description?: string;
  level?: NotificationLevel;
  fields?: NotificationField[];
  appId?: string;
}

const KIND_LEVEL: Record<NotificationKind, NotificationLevel> = { crash: 'bad', start: 'good', agent: 'warn', task: 'bad', info: 'info' };
const KIND_TITLE: Record<NotificationKind, string> = { crash: 'Приложение завершилось неожиданно', start: 'Приложение запущено', agent: 'Сервер', task: 'Задача по расписанию', info: 'Server Manager' };
const LEVEL_COLOR: Record<NotificationLevel, number> = { good: 0x2ecc71, bad: 0xe74c3c, warn: 0xf1c40f, info: 0x8b5cf6 };
const LEVEL_ICON: Record<NotificationLevel, string> = { good: '✅', bad: '⛔', warn: '⚠️', info: 'ℹ️' };
const clip = (value: string, max: number): string => value.length > max ? `${value.slice(0, max - 1)}…` : value;

export interface NotifierOptions {
  settings: () => NotificationSettings;
  logger: Logger;
  /** Подпись «откуда» — имя компьютера. */
  origin: () => string;
  fetchFn?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Интервалы повторной доставки уведомлений о запуске (мс). */
  startRetryDelaysMs?: readonly number[];
}

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 20;

export class Notifier {
  private opts: NotifierOptions;
  private recent = new Map<string, number>();
  private sentAt: number[] = [];
  private pending = new Set<Promise<void>>();

  constructor(options: NotifierOptions) { this.opts = options; }

  /** Настроен ли хотя бы один способ доставки. */
  get configured(): boolean {
    const s = this.opts.settings();
    return !!s.discordWebhookUrl || (!!s.telegramBotToken && !!s.telegramChatId);
  }

  /**
   * Отправляет сообщение, если включён соответствующий вид уведомлений и приложение разрешено в настройках.
   * Возвращает управление сразу.
   * Вместо готового сообщения можно передать просто текст: первая строка станет заголовком, остальное — описанием.
   */
  send(kind: NotificationKind, message: string | Omit<NotificationMessage, 'kind'>): void {
    const settings = this.opts.settings();
    if (kind === 'crash' && !settings.onAppCrash) return;
    if (kind === 'start' && !settings.onAppStart) return;
    if (kind === 'agent' && !settings.onAgentLost) return;
    if (!this.configured) return;

    const full = this.compose(kind, message);
    const appKey = this.resolveAppKey(full);

    if (!this.canSendToDiscord(settings, appKey) && !this.canSendToTelegram(settings, appKey)) return;
    if (!this.admit(`${full.kind}|${full.title}|${full.description ?? ''}|${(full.fields ?? []).map(field => `${field.name}=${field.value}`).join(';')}`)) return;

    const job: Promise<void> = this.deliver(settings, full).finally(() => this.pending.delete(job));
    this.pending.add(job);
  }

  /** Принудительная отправка (кнопка «Проверить»): ошибки возвращаются, чтобы пользователь увидел причину. */
  async test(): Promise<{ ok: boolean; message: string }> {
    const settings = this.opts.settings();
    if (!this.configured) return { ok: false, message: 'Не настроен ни Discord, ни Telegram' };
    const errors = await this.deliverCollecting(
      settings,
      { kind: 'info', level: 'good', title: 'Проверка уведомлений', description: 'Всё работает: это пробное сообщение от Server Manager.' },
      true,
    );
    return errors.length ? { ok: false, message: errors.join('; ') } : { ok: true, message: 'Сообщение отправлено' };
  }

  /** Приводит текст или частично заполненное сообщение к полному виду. */
  compose(kind: NotificationKind, message: string | Omit<NotificationMessage, 'kind'>): NotificationMessage {
    if (typeof message !== 'string') return { ...message, kind };
    const [first, ...rest] = message.trim().split('\n');
    // Значок в начале старого текстового сообщения («⚠️ Приложение…») заменяется цветной полосой и значком по важности
    const title = first.replace(/^[^\p{L}\p{N}«"]+/u, '').trim() || KIND_TITLE[kind];
    return { kind, title, description: rest.join('\n').trim() || undefined };
  }

  /** Подписка на события менеджера процессов: неожиданное завершение и запуск. */
  attach(manager: ProcessManager): () => void {
    const onExit = (event: ExitEvent & { appId?: string | number }) => {
      if (event.expected) return;
      this.send('crash', {
        appId: event.appId !== undefined ? String(event.appId) : event.appName,
        title: 'Приложение упало', level: 'bad', description: `«${event.appName}» завершилось неожиданно.`,
        fields: [{ name: 'Приложение', value: event.appName, inline: true }, { name: 'Код выхода', value: String(event.code ?? event.signal ?? '?'), inline: true }],
      });
    };
    const onStart = (event: { appId?: string | number; appName: string }) => this.send('start', {
      appId: event.appId !== undefined ? String(event.appId) : event.appName,
      title: 'Приложение запущено',
      level: 'good',
      description: `«${event.appName}» работает.`,
      fields: [{ name: 'Приложение', value: event.appName, inline: true }],
    });
    manager.on('exit', onExit);
    manager.on('start', onStart);
    return () => { manager.off('exit', onExit); manager.off('start', onStart); };
  }

  /** Дождаться отправки уже поставленных сообщений (при остановке панели и в тестах). */
  async flush(): Promise<void> { await Promise.allSettled([...this.pending]); }

  private resolveAppKey(message: NotificationMessage): string | undefined {
    if (message.appId) return String(message.appId);
    const appField = message.fields?.find(f => f.name.toLowerCase() === 'приложение');
    return appField?.value || undefined;
  }

  private isAppAllowed(mode: AppFilterMode | undefined, allowedApps: string[] | undefined, appKey: string | undefined): boolean {
    if (!appKey || (mode ?? 'all') === 'all') return true;
    return Array.isArray(allowedApps) && allowedApps.map(String).includes(String(appKey));
  }

  private canSendToDiscord(settings: NotificationSettings, appKey: string | undefined): boolean {
    return !!settings.discordWebhookUrl && this.isAppAllowed(settings.discordAppsMode, settings.discordAllowedApps, appKey);
  }

  private canSendToTelegram(settings: NotificationSettings, appKey: string | undefined): boolean {
    return !!settings.telegramBotToken && !!settings.telegramChatId && this.isAppAllowed(settings.telegramAppsMode, settings.telegramAllowedApps, appKey);
  }

  private admit(text: string): boolean {
    const now = (this.opts.now ?? Date.now)();
    this.sentAt = this.sentAt.filter(time => now - time < WINDOW_MS);
    const last = this.recent.get(text);
    if (last !== undefined && now - last < WINDOW_MS) return false;
    if (this.sentAt.length >= MAX_PER_WINDOW) return false;
    this.recent.set(text, now);
    if (this.recent.size > 200) for (const [key, time] of this.recent) if (now - time >= WINDOW_MS) this.recent.delete(key);
    this.sentAt.push(now);
    return true;
  }

  private async deliver(settings: NotificationSettings, message: NotificationMessage): Promise<void> {
    if (message.kind === 'start') {
      // Независимые каналы: успешная доставка не повторяется, даже если другой канал недоступен.
      const appKey = this.resolveAppKey(message);
      const channels: ('Discord' | 'Telegram')[] = [];
      if (this.canSendToDiscord(settings, appKey)) channels.push('Discord');
      if (this.canSendToTelegram(settings, appKey)) channels.push('Telegram');
      await Promise.all(channels.map(channel => this.deliverStart(settings, message, channel)));
      return;
    }
    const errors = await this.deliverCollecting(settings, message);
    for (const error of errors) this.opts.logger.warn(`Уведомление не отправлено: ${error}`);
  }

  private async deliverStart(settings: NotificationSettings, message: NotificationMessage, channel: 'Discord' | 'Telegram'): Promise<void> {
    const delays = this.opts.startRetryDelaysMs ?? [2000, 5000, 10000, 20000, 30000];
    const selected = channel === 'Discord'
      ? { ...settings, telegramBotToken: '', telegramChatId: '' }
      : { ...settings, discordWebhookUrl: '' };
    for (let attempt = 0; ; attempt++) {
      const errors = await this.deliverCollecting(selected, message);
      if (!errors.length) return;
      const error = errors.join('; ');
      // Постоянные ошибки конфигурации не исправятся повторной отправкой.
      const status = /: ответ (\d+)/.exec(error);
      if ((status && Number(status[1]) < 500 && Number(status[1]) !== 429) || attempt >= delays.length) {
        this.opts.logger.warn(`Уведомление не отправлено: ${error}`);
        return;
      }
      this.opts.logger.warn(`Повтор отправки уведомления о запуске (${channel}): ${error}`);
      await new Promise<void>(resolve => setTimeout(resolve, delays[attempt]));
      // Не отправляем старое уведомление, если пользователь отключил его или сменил канал.
      const current = this.opts.settings();
      const appKey = this.resolveAppKey(message);
      if (!current.onAppStart) return;
      if (channel === 'Discord' && (!this.canSendToDiscord(current, appKey) || current.discordWebhookUrl !== settings.discordWebhookUrl)) return;
      if (channel === 'Telegram' && (!this.canSendToTelegram(current, appKey) || current.telegramBotToken !== settings.telegramBotToken || current.telegramChatId !== settings.telegramChatId)) return;
    }
  }

  /** Карточка Discord. Ограничения Discord: заголовок до 256 знаков, описание до 4096, до 25 полей (имя до 256, значение до 1024). */
  private discordPayload(message: NotificationMessage): unknown {
    const level = message.level ?? KIND_LEVEL[message.kind];
    const origin = this.opts.origin();
    const fields = [...(message.fields ?? []), ...(origin ? [{ name: 'Компьютер', value: origin, inline: true }] : [])].slice(0, 25)
      .map(field => ({ name: clip(field.name, 256) || '—', value: clip(field.value, 1024) || '—', inline: field.inline !== false }));
    return {
      username: 'Server Manager',
      allowed_mentions: { parse: [] },
      embeds: [{
        title: `${LEVEL_ICON[level]} ${clip(message.title, 240)}`,
        ...(message.description ? { description: clip(message.description, 4000) } : {}),
        color: LEVEL_COLOR[level],
        ...(fields.length ? { fields } : {}),
        footer: { text: 'Server Manager' },
        timestamp: new Date((this.opts.now ?? Date.now)()).toISOString(),
      }],
    };
  }

  /** Текст для Telegram: заголовок, пустая строка, описание и поля по одному на строку. */
  private telegramText(message: NotificationMessage): string {
    const level = message.level ?? KIND_LEVEL[message.kind];
    const origin = this.opts.origin();
    const lines = [`${LEVEL_ICON[level]} ${message.title}`];
    if (message.description) lines.push('', message.description);
    const fields = [...(message.fields ?? []), ...(origin ? [{ name: 'Компьютер', value: origin }] : [])];
    if (fields.length) lines.push('', ...fields.map(field => `${field.name}: ${field.value}`));
    return clip(lines.join('\n'), 3900);
  }

  private async deliverCollecting(settings: NotificationSettings, message: NotificationMessage, ignoreAppFilter = false): Promise<string[]> {
    const fetchFn = this.opts.fetchFn ?? fetch;
    const errors: string[] = [];
    const appKey = ignoreAppFilter ? undefined : this.resolveAppKey(message);

    const post = async (label: string, url: string, body: unknown) => {
      try {
        const response = await fetchFn(url, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000), redirect: 'error',
        });
        if (!response.ok) errors.push(`${label}: ответ ${response.status}`);
      } catch (error) {
        errors.push(`${label}: ${(error as Error).message}`); // в тексте ошибки нет ни адреса вебхука, ни токена
      }
    };

    if (this.canSendToDiscord(settings, appKey)) {
      await post('Discord', settings.discordWebhookUrl, this.discordPayload(message));
    }
    if (this.canSendToTelegram(settings, appKey)) {
      await post('Telegram', `https://api.telegram.org/bot${settings.telegramBotToken}/sendMessage`, {
        chat_id: settings.telegramChatId,
        text: this.telegramText(message),
        disable_web_page_preview: true,
      });
    }
    return errors;
  }
}