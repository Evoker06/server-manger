// Хаб консоли: рассылает вывод приложений и события «запущено/остановлено» подключённым вкладкам браузера.
//
// Протокол (JSON-тексты). Клиент → сервер:
//   { "type": "subscribe", "app": 5 }     — получать вывод приложения (нужно право «Просмотр логов»), в ответ придёт история
//   { "type": "unsubscribe", "app": 5 }
//   { "type": "ping" }                    → { "type": "pong" }
// Сервер → клиент: hello · history · output · app-state · error · pong
//
// Безопасность — главное отличие от 1.x: там право читать консоль вычислялось ОДИН раз при подключении, и отнятые права или
// завершённый вход продолжали действовать до закрытия вкладки. Здесь права проверяются при каждой отправке по свежим данным
// (с короткой выдержкой, чтобы не обращаться к базе на каждую строку), а раз в несколько секунд все соединения перепроверяются
// целиком: вышел из системы, удалён, отозвано право — подключение закрывается.

import type { AppRecord } from '../apps/app-types.ts';
import type { ExitEvent, OutputEvent, ProcessManager } from '../apps/process-manager.ts';
import type { AuthUser } from '../security/auth-service.ts';
import type { WsConnection } from './websocket-server.ts';

export interface ConsoleHubOptions {
  manager: ProcessManager;
  apps: { get(id: number): AppRecord | undefined };
  /** Свежие данные пользователя по сессии; null — сессия закончилась или пользователь удалён. */
  resolveSession(sessionId: string): AuthUser | null;
  maxConnectionsPerUser: number;
  recheckMs: number;
  /** Верхний предел размера одного события вывода (защита от гигантских сообщений). */
  maxEventChars?: number;
  now?: () => number;
}

interface HubClient {
  connection: WsConnection;
  sessionId: string;
  user: AuthUser;
  checkedAt: number;
  subscriptions: Set<number>;
  badMessages: number;
}

const MAX_BAD_MESSAGES = 5;
const MAX_MESSAGE_CHARS = 4096;

export class ConsoleHub {
  private clients = new Set<HubClient>();
  private opts: ConsoleHubOptions;
  private sweepTimer: NodeJS.Timeout;
  private now: () => number;
  private onOutput = (event: OutputEvent) => this.dispatchOutput(event);
  private onStart = (event: { appId: number }) => this.dispatchState(event.appId, { running: true });
  private onExit = (event: ExitEvent) => this.dispatchState(event.appId, { running: false, code: event.code, expected: event.expected });

  constructor(options: ConsoleHubOptions) {
    this.opts = options;
    this.now = options.now ?? Date.now;
    options.manager.on('output', this.onOutput);
    options.manager.on('start', this.onStart);
    options.manager.on('exit', this.onExit);
    // Перепроверка даже без событий: вкладка, где человека вышли из системы, не должна оставаться подключённой «тихо»
    this.sweepTimer = setInterval(() => { for (const client of [...this.clients]) this.currentUser(client); }, options.recheckMs);
    this.sweepTimer.unref();
  }

  get clientCount(): number { return this.clients.size; }

  handleConnection(connection: WsConnection, context: { user: AuthUser }): void {
    const user = context.user;
    const sameUser = [...this.clients].filter(client => client.user.id === user.id).length;
    if (sameUser >= this.opts.maxConnectionsPerUser) { connection.close(1008, 'Слишком много подключений'); return; }

    const client: HubClient = { connection, sessionId: user.sessionId as string, user, checkedAt: this.now(), subscriptions: new Set(), badMessages: 0 };
    this.clients.add(client);
    connection.on('close', () => this.clients.delete(client));
    connection.on('message', (text: string) => this.onMessage(client, text));
    this.send(client, { type: 'hello', user: { id: user.id, username: user.username } });
  }

  stop(): void {
    clearInterval(this.sweepTimer);
    this.opts.manager.off('output', this.onOutput);
    this.opts.manager.off('start', this.onStart);
    this.opts.manager.off('exit', this.onExit);
  }

  private send(client: HubClient, message: unknown): void {
    client.connection.sendText(JSON.stringify(message));
  }

  /**
   * Актуальные данные пользователя. Не чаще раза в recheckMs обращается к базе; если вход закончился или пользователь
   * должен сменить пароль — закрывает соединение и возвращает null.
   */
  private currentUser(client: HubClient): AuthUser | null {
    if (this.now() - client.checkedAt >= this.opts.recheckMs) {
      const fresh = this.opts.resolveSession(client.sessionId);
      client.checkedAt = this.now();
      if (!fresh || fresh.mustChangePassword) {
        this.clients.delete(client);
        client.connection.close(1008, 'Сеанс завершён');
        return null;
      }
      client.user = fresh;
    }
    return client.user;
  }

  private bad(client: HubClient, code: string, message: string): void {
    this.send(client, { type: 'error', code, message });
    if (++client.badMessages > MAX_BAD_MESSAGES) client.connection.close(1008, 'Слишком много некорректных сообщений');
  }

  private onMessage(client: HubClient, text: string): void {
    if (text.length > MAX_MESSAGE_CHARS) return this.bad(client, 'too_large', 'Сообщение слишком длинное');
    let message: { type?: unknown; app?: unknown };
    try { message = JSON.parse(text); } catch { return this.bad(client, 'bad_json', 'Ожидается JSON'); }
    if (message === null || typeof message !== 'object') return this.bad(client, 'bad_json', 'Ожидается объект JSON');

    if (message.type === 'ping') return this.send(client, { type: 'pong' });

    if (message.type === 'subscribe' || message.type === 'unsubscribe') {
      const appId = message.app;
      if (typeof appId !== 'number' || !Number.isInteger(appId)) return this.bad(client, 'bad_app', 'Укажите номер приложения');
      if (message.type === 'unsubscribe') { client.subscriptions.delete(appId); return; }

      const user = this.currentUser(client);
      if (!user) return;
      if (!user.permissions.has('logs.view')) return this.bad(client, 'forbidden', 'Нет права на просмотр консоли');
      if (!this.opts.apps.get(appId)) return this.bad(client, 'not_found', 'Приложение не найдено');
      client.subscriptions.add(appId);
      const events = this.opts.manager.history(appId).map(event => ({ stream: event.stream, data: this.clip(event.data), time: event.time }));
      return this.send(client, { type: 'history', app: appId, events });
    }
    this.bad(client, 'unknown_type', 'Неизвестный тип сообщения');
  }

  private clip(data: string): string {
    const limit = this.opts.maxEventChars ?? 64 * 1024;
    return data.length > limit ? data.slice(0, limit) + '… [обрезано]' : data;
  }

  private dispatchOutput(event: OutputEvent): void {
    for (const client of [...this.clients]) {
      if (!client.subscriptions.has(event.appId)) continue;
      const user = this.currentUser(client);
      if (!user) continue;
      if (!user.permissions.has('logs.view')) {
        // Право отняли, пока консоль была открыта: подписка снимается, вкладка узнаёт причину
        client.subscriptions.clear();
        this.send(client, { type: 'error', code: 'forbidden', message: 'Право на просмотр консоли отозвано' });
        continue;
      }
      this.send(client, { type: 'output', app: event.appId, stream: event.stream, data: this.clip(event.data), time: event.time });
    }
  }

  private dispatchState(appId: number, state: Record<string, unknown>): void {
    for (const client of [...this.clients]) {
      const user = this.currentUser(client);
      if (user && user.permissions.has('apps.view')) this.send(client, { type: 'app-state', app: appId, ...state });
    }
  }
}
