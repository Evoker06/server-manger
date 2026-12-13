// Общие помощники HTTP: IP клиента, JSON-тело с ограничением размера, ответы и защитные заголовки.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { UserError } from '../common/errors.ts';

export interface Logger {
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, error?: unknown): void;
}

export const consoleLogger: Logger = {
  info: (message, meta) => console.log(`[info] ${message}`, meta ?? ''),
  warn: (message, meta) => console.warn(`[warn] ${message}`, meta ?? ''),
  error: (message, error) => console.error(`[error] ${message}`, error ?? ''),
};

export const MAX_URL_LENGTH = 8192;
export const DEFAULT_JSON_LIMIT_BYTES = 1024 * 1024;

/**
 * IP клиента. Заголовку X-Forwarded-For можно верить только если перед панелью стоит доверенный прокси (nginx, Caddy):
 * иначе любой посетитель припишет себе чужой адрес и обойдёт блокировку по IP. Поэтому при trustProxy = 0 заголовок
 * игнорируется, а при trustProxy = N берётся адрес на N-м месте СПРАВА: правее всех стоят записи наших собственных прокси,
 * а всё, что клиент дописал слева, подделано.
 */
export function clientIp(req: IncomingMessage, trustProxy: number): string {
  const direct = req.socket.remoteAddress ?? 'unknown';
  if (trustProxy <= 0) return direct;
  const header = req.headers['x-forwarded-for'];
  const list = String(Array.isArray(header) ? header.join(',') : header ?? '').split(',').map(part => part.trim()).filter(Boolean);
  if (list.length === 0) return direct;
  return list[Math.max(0, list.length - trustProxy)];
}

/** Подключение защищено (HTTPS): напрямую или через доверенный прокси, сообщивший X-Forwarded-Proto. */
export function connectionIsHttps(req: IncomingMessage, trustProxy: number): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  if (trustProxy <= 0) return false;
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

/**
 * Строгая политика безопасности содержимого. Без 'unsafe-inline': страницы панели не содержат встроенных скриптов и стилей,
 * поэтому внедрённый злоумышленником скрипт браузер просто не выполнит.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function applySecurityHeaders(res: ServerResponse, options: { secure: boolean }): void {
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cache-Control', 'no-store'); // ответы API содержат данные пользователя и не должны оседать в кэше
  if (options.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

export function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, ...headers });
  res.end(body);
}

/** Превращает любую ошибку в ответ. Подробности непредвиденных ошибок — только в журнал, клиенту — общая фраза. */
export function sendError(res: ServerResponse, error: unknown, logger: Logger): void {
  if (res.headersSent) {
    // Ответ уже начат (например, скачивание файла): остаётся только оборвать соединение, чтобы клиент не принял
    // обрезанный файл за целый.
    res.destroy();
    return;
  }
  if (error instanceof UserError) {
    const headers: Record<string, string> = {};
    const retry = error.details.retryAfterSeconds;
    if (typeof retry === 'number') headers['retry-after'] = String(retry);
    if (error.status === 413) headers.connection = 'close'; // непрочитанное тело не должно занимать соединение
    sendJson(res, error.status, { error: { code: error.code, message: error.message, details: error.details } }, headers);
    return;
  }
  logger.error('Непредвиденная ошибка при обработке запроса', error);
  sendJson(res, 500, { error: { code: 'internal', message: 'Внутренняя ошибка сервера. Подробности записаны в журнал.', details: {} } });
}

/** Читает JSON-тело запроса. Размер ограничен: иначе один клиент мог бы занять всю память. */
/** Тело, уже прочитанное и проверенное по подписи (запросы агентов): обработчики получают его так же, как обычное. */
export type BufferedRequest = IncomingMessage & { smBody?: Buffer };

export async function readJsonBody(req: IncomingMessage, limitBytes: number = DEFAULT_JSON_LIMIT_BYTES): Promise<unknown> {
  const buffered = (req as BufferedRequest).smBody;
  if (buffered) {
    if (buffered.length > limitBytes) throw new UserError('Слишком большой запрос', 413, 'payload_too_large');
    if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new UserError('Ожидается JSON (Content-Type: application/json)', 415, 'unsupported_media_type');
    try { return JSON.parse(buffered.toString('utf8')); } catch { throw new UserError('Некорректный JSON в запросе', 400, 'invalid_json'); }
  }
  const declared = req.headers['content-length'] === undefined ? NaN : Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limitBytes) throw new UserError('Слишком большой запрос', 413, 'payload_too_large');

  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  const hasBody = declared > 0 || req.headers['transfer-encoding'] !== undefined;
  if (!hasBody) return {};
  if (!contentType.startsWith('application/json')) throw new UserError('Ожидается JSON (Content-Type: application/json)', 415, 'unsupported_media_type');

  const text = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > limitBytes) {
        req.off('data', onData);
        req.resume(); // остаток отбрасываем, чтобы ответ мог уйти
        reject(new UserError('Слишком большой запрос', 413, 'payload_too_large'));
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.once('error', reject);
  });
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new UserError('Некорректный JSON в запросе', 400, 'invalid_json');
  }
}

/** Запрос пришёл с самого компьютера панели напрямую, а не через обратный прокси (за прокси все запросы выглядят «локальными»). */
export function isDirectLoopback(req: { headers: Record<string, unknown>; socket: { remoteAddress?: string } }): boolean {
  const headers = req.headers;
  if (headers['x-forwarded-for'] || headers.forwarded || headers['x-real-ip']) return false;
  // Туннель или перенаправление порта на этом же компьютере тоже приходят с 127.0.0.1, но браузер при этом открывал не localhost
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(headers.host ?? ''))) return false;
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
}
