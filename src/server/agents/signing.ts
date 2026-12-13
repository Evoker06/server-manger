// Подпись запросов между главной панелью и агентом (протокол 2).
//
// Каждый запрос несёт заголовки:
//   x-sm-agent  — идентификатор агента (чтобы запрос не приняли «не за того»)
//   x-sm-ts     — время в миллисекундах; старше 60 секунд отклоняется
//   x-sm-nonce  — случайное число; повтор отклоняется (защита от перехвата и повторной отправки)
//   x-sm-body   — SHA-256 тела (JSON) либо «STREAM» для крупных двоичных частей загрузки (тогда подписывается длина тела)
//   x-sm-user   — имя пользователя главной панели (для журнала агента)
//   x-sm-perms  — права этого пользователя, через запятую. Отсутствие права = нет доступа (в 1.x было наоборот)
//   x-sm-sig    — HMAC-SHA256 от всех перечисленных значений, метода и адреса, ключ — общий секрет пары
//
// Что это даёт: подделать запрос, не зная секрета, нельзя; изменить адрес, метод, пользователя, права или тело по дороге нельзя;
// записанный запрос второй раз не сработает. Чего это НЕ даёт: шифрования. Без HTTPS (или VPN) содержимое видно тем, кто «слушает»
// сеть, поэтому для интернета HTTPS обязателен. Для «STREAM» целостность самих байтов частей загрузки обеспечивает транспорт.

import crypto from 'node:crypto';

export const MAX_SKEW_MS = 60_000;
export const EMPTY_BODY_HASH = crypto.createHash('sha256').update('').digest('hex');
export const STREAM = 'STREAM';

export interface SignedParts {
  agentId: string;
  method: string;
  target: string;
  ts: string;
  nonce: string;
  bodyHash: string;
  user: string;
  perms: string;
  length: string;
}

export const sha256 = (data: Buffer | string): string => crypto.createHash('sha256').update(data).digest('hex');

export function signature(secret: string, parts: SignedParts): string {
  const text = ['SMv2', parts.agentId, parts.method.toUpperCase(), parts.target, parts.ts, parts.nonce, parts.bodyHash, parts.user, parts.perms, parts.length].join('\n');
  return crypto.createHmac('sha256', secret).update(text).digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8'), right = Buffer.from(b, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export interface BuildInput {
  agentId: string;
  secret: string;
  method: string;
  target: string;
  /** Буфер (JSON), STREAM (двоичная часть) или null (запрос без тела). */
  body: Buffer | typeof STREAM | null;
  contentLength?: number;
  user: string;
  permissions: Iterable<string>;
  now?: number;
}

export function buildHeaders(input: BuildInput): Record<string, string> {
  const perms = [...input.permissions].sort().join(',');
  const parts: SignedParts = {
    agentId: input.agentId, method: input.method, target: input.target, ts: String(input.now ?? Date.now()), nonce: crypto.randomBytes(12).toString('hex'),
    bodyHash: input.body === STREAM ? STREAM : input.body ? sha256(input.body) : EMPTY_BODY_HASH,
    user: encodeURIComponent(input.user), perms, length: String(input.body === STREAM ? input.contentLength ?? 0 : input.body?.length ?? 0),
  };
  return {
    'x-sm-agent': parts.agentId, 'x-sm-ts': parts.ts, 'x-sm-nonce': parts.nonce, 'x-sm-body': parts.bodyHash,
    'x-sm-user': parts.user, 'x-sm-perms': parts.perms, 'x-sm-sig': signature(input.secret, parts),
  };
}

/** Запоминает случайные числа последних запросов, чтобы повтор был отклонён. Память ограничена: старые записи удаляются. */
export class NonceCache {
  private seen = new Map<string, number>();
  private ttl: number;
  constructor(ttlMs = MAX_SKEW_MS * 2) { this.ttl = ttlMs; }
  /** true — число уже встречалось (повтор). */
  replayed(nonce: string, now = Date.now()): boolean {
    if (this.seen.size > 5000) for (const [key, expires] of this.seen) if (expires <= now) this.seen.delete(key);
    if (this.seen.size > 50_000) this.seen.clear(); // защита от переполнения: после очистки действует проверка времени
    const known = this.seen.get(nonce);
    if (known !== undefined && known > now) return true;
    this.seen.set(nonce, now + this.ttl);
    return false;
  }
}

export interface VerifyInput {
  secret: string;
  agentId: string;
  method: string;
  target: string;
  headers: Record<string, string | string[] | undefined>;
  /** Заявленная длина тела запроса (content-length), если есть. */
  declaredLength: number;
  nonces: NonceCache;
  now?: number;
}

export type VerifyResult =
  | { ok: true; user: string; permissions: string[]; bodyHash: string }
  | { ok: false; reason: string };

const one = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? '';

export function verifyHeaders(input: VerifyInput): VerifyResult {
  const now = input.now ?? Date.now();
  const h = input.headers;
  const claimed = one(h['x-sm-agent']);
  if (claimed !== input.agentId) return { ok: false, reason: 'Запрос адресован другому агенту' };
  const ts = one(h['x-sm-ts']), nonce = one(h['x-sm-nonce']), bodyHash = one(h['x-sm-body']), userRaw = one(h['x-sm-user']), perms = one(h['x-sm-perms']), sig = one(h['x-sm-sig']);
  if (!/^\d{10,16}$/.test(ts) || !/^[0-9a-f]{16,64}$/.test(nonce) || !/^[0-9a-f]{64}$|^STREAM$/.test(bodyHash) || !/^[0-9a-f]{64}$/.test(sig)) return { ok: false, reason: 'Некорректные заголовки подписи' };
  if (Math.abs(now - Number(ts)) > MAX_SKEW_MS) return { ok: false, reason: 'Метка времени вне допустимого окна (проверьте время на обоих компьютерах)' };
  let user: string;
  try { user = decodeURIComponent(userRaw); } catch { return { ok: false, reason: 'Некорректное имя пользователя' }; }
  // Длина тела подписывается всегда и берётся из заголовка content-length самого запроса: изменить её по дороге нельзя
  const length = String(Math.max(0, Math.trunc(input.declaredLength) || 0));
  const expected = signature(input.secret, { agentId: input.agentId, method: input.method, target: input.target, ts, nonce, bodyHash, user: userRaw, perms, length });
  if (!safeEqualHex(expected, sig)) return { ok: false, reason: 'Подпись не совпадает' };
  // Повтор проверяется ПОСЛЕ подписи: иначе посторонний мог бы «забить» кэш чужими числами
  if (input.nonces.replayed(nonce, now)) return { ok: false, reason: 'Повторный запрос' };
  return { ok: true, user, permissions: perms ? perms.split(',').filter(Boolean) : [], bodyHash };
}
