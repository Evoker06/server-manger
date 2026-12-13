// Сторона АГЕНТА: подключение к главной панели одноразовым кодом и проверка подписанных запросов.
//
// Как подключается агент:
//  1. Администратор агента получает одноразовый код (8 символов, действует 30 минут) — в интерфейсе агента, командой с самого
//     компьютера агента или из журнала при первом запуске.
//  2. Администратор главной панели вводит адрес агента и код. Панель обращается к агенту; агент проверяет код (не более 8 ошибок на ВСЕ
//     попытки подряд, потом приём кодов блокируется на 30 минут), создаёт случайный секрет и передаёт его панели.
//  3. С этого момента каждый запрос панели подписан этим секретом (agents/signing.ts). Секрет хранится в config.json агента (права 0600).
// Один агент — одна главная панель: повторное подключение заменяет секрет, и прежняя панель теряет доступ.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import type { IncomingMessage } from 'node:http';
import { UserError } from '../common/errors.ts';
import { saveConfigPatch, type Config } from '../config/config-store.ts';
import type { Logger } from '../http/http-utils.ts';
import type { AuthUser } from '../security/auth-service.ts';
import type { PermissionRegistry } from '../security/permissions.ts';
import { NonceCache, STREAM, sha256, verifyHeaders } from './signing.ts';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // без похожих знаков: 0/O, 1/I/L
const CODE_LENGTH = 8;
const CODE_TTL_MS = 30 * 60_000;
const MAX_CODE_FAILURES = 8;
const LOCKOUT_MS = 30 * 60_000;
const MAX_SIGNED_BODY = 8 * 1024 * 1024;
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'];

/** Адреса, по которым главная панель может обратиться к этому компьютеру. */
export function connectionAddresses(config: Config): string[] {
  const { port, host, publicUrl } = config.server;
  const result: string[] = [];
  const add = (address: string) => { try { const origin = new URL(address).origin; if (!result.includes(origin)) result.push(origin); } catch { /* неверный publicUrl */ } };
  if (publicUrl) add(String(publicUrl));
  if (host && !['0.0.0.0', '::'].includes(String(host))) add(`http://${String(host).includes(':') ? `[${host}]` : host}:${port}`);
  else {
    const found = Object.entries(os.networkInterfaces())
      .flatMap(([name, list]) => (list ?? []).filter(item => item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.')).map(item => ({ name, address: item.address })));
    // виртуальные сети (Docker, WSL, VirtualBox…) — в конец списка
    const virtual = (name: string) => /docker|veth|br-|vethernet|wsl|virtualbox|vmware|hyper-v/i.test(name);
    for (const item of found.sort((a, b) => Number(virtual(a.name)) - Number(virtual(b.name)))) add(`http://${item.address}:${port}`);
  }
  return result;
}

export interface AgentServiceOptions {
  config: Config;
  configFile: string;
  logger: Logger;
  version: string;
  /** Файл-метка «агент подключён к панели»: секрет создаётся при первом запуске заранее, а подключение — отдельное событие. */
  pairedMarker: string;
  now?: () => number;
}

export class AgentService {
  private opts: AgentServiceOptions;
  private code: { value: string; expiresAt: number } | null = null;
  private failures = 0;
  private lockedUntil = 0;
  private lastRequest: { at: number; ip: string } | null = null;
  private now: () => number;

  constructor(options: AgentServiceOptions) { this.opts = options; this.now = options.now ?? Date.now; }

  get enabled(): boolean { return !!this.opts.config.agent.enabled; }
  get onlyMode(): boolean { return this.enabled && !!this.opts.config.agent.onlyMode; }
  get paired(): boolean { try { return fs.existsSync(this.opts.pairedMarker); } catch { return false; } }
  get id(): string { return String(this.opts.config.agent.id); }
  get name(): string { return String(this.opts.config.agent.name || os.hostname()); }

  /**
   * Идентификатор и секрет агента создаются при первой загрузке настроек (config/config-store.ts). Здесь только страховка:
   * если по какой-то причине их нет, они создаются сейчас.
   */
  ensureIdentity(): void {
    if (!this.enabled) return;
    const patch: Record<string, string> = {};
    if (!this.id) patch.id = crypto.randomBytes(8).toString('hex');
    if (!this.opts.config.agent.token) patch.token = crypto.randomBytes(32).toString('hex');
    if (!Object.keys(patch).length) return;
    saveConfigPatch(this.opts.configFile, { agent: patch });
    Object.assign(this.opts.config.agent, patch);
  }

  status() {
    const code = this.code && this.code.expiresAt > this.now() ? this.code : null;
    return {
      enabled: this.enabled, onlyMode: this.onlyMode, paired: this.paired, id: this.id, name: this.name,
      code: code?.value ?? null, codeExpiresAt: code?.expiresAt ?? null, lockedUntil: this.lockedUntil > this.now() ? this.lockedUntil : null,
      addresses: connectionAddresses(this.opts.config), listensExternally: !LOOPBACK_HOSTS.includes(String(this.opts.config.server.host)),
      lastRequest: this.lastRequest,
    };
  }

  /** Отмечает успешный запрос главной панели — по нему видно, что связь есть. */
  seen(ip: string): void { this.lastRequest = { at: this.now(), ip }; }

  /** Включение режима агента из интерфейса. Если панель слушает только этот компьютер, нужен перезапуск. */
  enable(): { restartRequired: boolean } {
    const restartRequired = LOOPBACK_HOSTS.includes(String(this.opts.config.server.host));
    saveConfigPatch(this.opts.configFile, { agent: { enabled: true }, ...(restartRequired ? { server: { host: '0.0.0.0' } } : {}) });
    this.opts.config.agent.enabled = true;
    this.ensureIdentity();
    return { restartRequired };
  }

  /** Краткий ответ без входа: чтобы главная панель могла проверить адрес до ввода кода. */
  hello() {
    if (!this.enabled) throw new UserError('Не найдено', 404, 'not_found');
    return { product: 'server-manager', name: this.name, platform: process.platform, version: this.opts.version, paired: this.paired, codeActive: !!this.status().code };
  }

  createCode(): { code: string; expiresAt: number } {
    if (!this.enabled) throw new UserError('Режим агента выключен (agent.enabled)', 409, 'agent_disabled');
    let value = '';
    for (let i = 0; i < CODE_LENGTH; i++) value += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    this.code = { value, expiresAt: this.now() + CODE_TTL_MS };
    this.failures = 0;
    return { code: value, expiresAt: this.code.expiresAt };
  }

  /** Обмен кода на секрет. Вызывается без входа, поэтому всё ограничено: время жизни кода, число ошибок, блокировка. */
  pair(codeInput: unknown, ip: string): { agentId: string; name: string; secret: string; version: string } {
    if (!this.enabled) throw new UserError('Не найдено', 404, 'not_found');
    const now = this.now();
    if (this.lockedUntil > now) throw new UserError(`Приём кодов временно заблокирован после неверных попыток. Повторите через ${Math.ceil((this.lockedUntil - now) / 60_000)} мин.`, 429, 'agent_locked');
    const given = typeof codeInput === 'string' ? codeInput.trim().toUpperCase().replace(/[\s-]/g, '') : '';
    if (!this.code || this.code.expiresAt <= now) throw new UserError('Код не создан или истёк. Создайте новый код на агенте.', 400, 'code_expired');
    const expected = Buffer.from(this.code.value), actual = Buffer.from(given.padEnd(CODE_LENGTH, '\0').slice(0, 64));
    const good = given.length === CODE_LENGTH && expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    if (!good) {
      this.failures++;
      this.opts.logger.warn(`Неверный код подключения агента с ${ip} (${this.failures} из ${MAX_CODE_FAILURES})`);
      if (this.failures >= MAX_CODE_FAILURES) { this.code = null; this.lockedUntil = now + LOCKOUT_MS; this.failures = 0; throw new UserError('Слишком много неверных кодов: код аннулирован, приём заблокирован на 30 минут', 429, 'agent_locked'); }
      throw new UserError('Неверный код', 400, 'bad_code');
    }
    this.code = null; this.failures = 0;
    const secret = crypto.randomBytes(32).toString('hex'); // новый секрет для этой пары: прежний (и любая прежняя панель) перестаёт действовать
    saveConfigPatch(this.opts.configFile, { agent: { token: secret } });
    this.opts.config.agent.token = secret;
    fs.writeFileSync(this.opts.pairedMarker, new Date(this.now()).toISOString(), { mode: 0o600 });
    this.opts.logger.info(`Агент подключён к главной панели (${ip})`);
    return { agentId: this.id, name: this.name, secret, version: this.opts.version };
  }

  /** Отключение: секрет меняется на новый, который никто не знает, — подписи прежней панели больше не проходят. */
  unpair(): void {
    const secret = crypto.randomBytes(32).toString('hex');
    saveConfigPatch(this.opts.configFile, { agent: { token: secret } });
    this.opts.config.agent.token = secret;
    fs.rmSync(this.opts.pairedMarker, { force: true });
  }

  info() { return { id: this.id, name: this.name, hostname: os.hostname(), platform: process.platform, arch: os.arch(), version: this.opts.version, uptimeSeconds: Math.round(os.uptime()), paired: this.paired }; }
}

/** Проверка подписанных запросов на стороне агента: превращает запрос в «пользователя» с явно переданными правами. */
export class AgentAuth {
  private service: AgentService;
  private permissions: PermissionRegistry;
  private config: Config;
  private nonces = new NonceCache();
  private lastWarn = 0;
  private logger: Logger;

  constructor(deps: { service: AgentService; permissions: PermissionRegistry; config: Config; logger: Logger }) {
    this.service = deps.service; this.permissions = deps.permissions; this.config = deps.config; this.logger = deps.logger;
  }

  private opts_hasToken(): boolean { return !!this.config.agent.token; }

  /** Есть ли у запроса признаки подписи (тогда обычный вход по cookie не применяется). */
  static isSigned(req: IncomingMessage): boolean { return req.headers['x-sm-sig'] !== undefined; }

  async authenticate(req: IncomingMessage & { smBody?: Buffer }, method: string, target: string): Promise<AuthUser> {
    if (!this.service.enabled || !this.opts_hasToken()) throw new UserError('Режим агента выключен', 401, 'agent_disabled');
    const declared = req.headers['content-length'] === undefined ? 0 : Number(req.headers['content-length']);
    const result = verifyHeaders({ secret: String(this.config.agent.token), agentId: this.service.id, method, target, headers: req.headers, declaredLength: declared, nonces: this.nonces });
    if (!result.ok) {
      const now = Date.now();
      if (now - this.lastWarn > 60_000) { this.lastWarn = now; this.logger.warn(`Отклонён запрос с подписью: ${result.reason}`); }
      throw new UserError(result.reason, 401, 'bad_signature');
    }
    // Тело: JSON читается и сверяется с подписанным хешем, двоичные части (STREAM) идут потоком — их длина уже подписана
    if (result.bodyHash !== STREAM) {
      const hasBody = declared > 0 || req.headers['transfer-encoding'] !== undefined;
      if (hasBody) {
        if (declared > MAX_SIGNED_BODY || (declared === 0)) throw new UserError('Слишком большой запрос', 413, 'payload_too_large');
        const chunks: Buffer[] = []; let total = 0;
        for await (const chunk of req) { total += (chunk as Buffer).length; if (total > MAX_SIGNED_BODY) throw new UserError('Слишком большой запрос', 413, 'payload_too_large'); chunks.push(chunk as Buffer); }
        const body = Buffer.concat(chunks);
        if (sha256(body) !== result.bodyHash) throw new UserError('Тело запроса не соответствует подписи', 401, 'bad_signature');
        req.smBody = body;
      } else if (result.bodyHash !== sha256('')) throw new UserError('Тело запроса не соответствует подписи', 401, 'bad_signature');
    }
    if (!/^[\p{L}\p{N}_.@ -]{1,80}$/u.test(result.user)) throw new UserError('Некорректное имя пользователя в запросе', 400, 'bad_request');
    this.service.seen(req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '');
    // Только известные агенту права; отсутствие права = нет доступа
    const granted = result.permissions.filter(id => this.permissions.has(id));
    return { id: 0, username: `${result.user}@главная-панель`, role: 'agent', permissions: new Set(granted), mustChangePassword: false };
  }
}
