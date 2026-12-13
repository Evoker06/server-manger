// Защита от подбора пароля: считает неудачные попытки входа по IP-адресу и по логину.
//
// Исправлено по сравнению со старой версией:
//  - Старый счётчик при переполнении (5000 записей) вызывал attempts.clear() — то есть ВСЕ блокировки сбрасывались.
//    Атакующему достаточно было прислать 5000 выдуманных логинов, чтобы обнулить блокировку своего IP и свободно
//    подбирать пароль. Теперь при переполнении удаляются самые старые записи, а блокировки активных нарушителей остаются.
//  - IPv6-адреса считаются по сети /64: у одного провайдера на пользователя приходится целая сеть,
//    и иначе можно было бы менять адрес при каждой попытке.
//  - Ключи ограничены по длине, чтобы нельзя было занять память гигантскими «логинами».

export interface LimiterOptions {
  maxFailsPerIp: number;
  maxFailsPerUser: number;
  windowMs: number;
  maxTrackedKeys?: number;
  now?: () => number;
}

export interface LimitStatus {
  blocked: boolean;
  /** Через сколько секунд можно пробовать снова (для заголовка Retry-After). */
  retryAfterSeconds: number;
}

/** Приводит IP к стабильному виду: убирает ::ffff:, IPv6 сводит к /64. */
export function normalizeIp(ip: string | undefined): string {
  if (!ip) return 'unknown';
  let value = ip.trim().toLowerCase();
  if (value.startsWith('::ffff:') && value.includes('.')) value = value.slice(7); // IPv4 внутри IPv6
  if (value.includes(':')) {
    // IPv6: берём первые четыре группы (/64). Сокращение :: раскрываем, чтобы разные записи одного адреса совпали.
    const [head, tail = ''] = value.split('::');
    const headGroups = head ? head.split(':') : [];
    const tailGroups = value.includes('::') && tail ? tail.split(':') : [];
    const missing = value.includes('::') ? 8 - headGroups.length - tailGroups.length : 0;
    const groups = [...headGroups, ...Array(Math.max(0, missing)).fill('0'), ...tailGroups];
    return groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':') + '::/64';
  }
  return value;
}

const normalizeUser = (username: string): string => String(username ?? '').trim().toLowerCase().slice(0, 64);

class FailureCounter {
  private attempts = new Map<string, number[]>();
  private limit: number;
  private windowMs: number;
  private maxKeys: number;
  private now: () => number;

  // Поля объявлены явно: Node запускает TypeScript простым «стиранием типов», а сокращённая запись
  // «constructor(private x)» в таком режиме не поддерживается.
  constructor(limit: number, windowMs: number, maxKeys: number, now: () => number) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.now = now;
  }

  private recent(key: string): number[] {
    const cutoff = this.now() - this.windowMs;
    const list = (this.attempts.get(key) ?? []).filter(time => time > cutoff);
    if (list.length) this.attempts.set(key, list); else this.attempts.delete(key);
    return list;
  }

  status(key: string): LimitStatus {
    const list = this.recent(key);
    if (list.length < this.limit) return { blocked: false, retryAfterSeconds: 0 };
    // Блокировка заканчивается, когда самая старая из «лишних» попыток выйдет из окна
    const unblockAt = list[list.length - this.limit] + this.windowMs;
    return { blocked: true, retryAfterSeconds: Math.max(1, Math.ceil((unblockAt - this.now()) / 1000)) };
  }

  add(key: string): void {
    if (this.attempts.size >= this.maxKeys) this.makeRoom();
    this.attempts.set(key, [...this.recent(key), this.now()]);
  }

  clear(key: string): void { this.attempts.delete(key); }

  /**
   * Освобождаем место. Порядок важен:
   *  1. устаревшие записи (попытки вышли из окна) — удаляются всегда;
   *  2. затем самые давние записи, которые ещё НЕ привели к блокировке: это «мусор» от одиночных промахов;
   *  3. заблокированные нарушители удаляются в самую последнюю очередь.
   * Поэтому забить таблицу выдуманными логинами и адресами, чтобы сбросить собственную блокировку, нельзя.
   */
  private makeRoom(): void {
    for (const key of [...this.attempts.keys()]) this.recent(key);
    let surplus = this.attempts.size - this.maxKeys + 1;
    if (surplus <= 0) return;
    // Map хранит порядок вставки, поэтому обход идёт от самых давних записей к самым новым
    for (const [key, list] of this.attempts) {
      if (surplus <= 0) break;
      if (list.length < this.limit) { this.attempts.delete(key); surplus--; }
    }
    for (const key of [...this.attempts.keys()]) {
      if (surplus <= 0) break;
      this.attempts.delete(key);
      surplus--;
    }
  }
}

export class LoginLimiter {
  private byIp: FailureCounter;
  private byUser: FailureCounter;

  constructor(options: LimiterOptions) {
    const now = options.now ?? Date.now;
    const maxKeys = options.maxTrackedKeys ?? 20000;
    this.byIp = new FailureCounter(options.maxFailsPerIp, options.windowMs, maxKeys, now);
    this.byUser = new FailureCounter(options.maxFailsPerUser, options.windowMs, maxKeys, now);
  }

  /** Можно ли вообще пробовать войти? Проверяется ДО сравнения пароля. */
  check(ip: string | undefined, username: string): LimitStatus {
    const a = this.byIp.status(normalizeIp(ip));
    const b = this.byUser.status(normalizeUser(username));
    return { blocked: a.blocked || b.blocked, retryAfterSeconds: Math.max(a.retryAfterSeconds, b.retryAfterSeconds) };
  }

  recordFailure(ip: string | undefined, username: string): void {
    this.byIp.add(normalizeIp(ip));
    this.byUser.add(normalizeUser(username));
  }

  /** Успешный вход обнуляет счётчик логина (человек вспомнил пароль), но счётчик IP не трогает: иначе можно «лечить» его чужим успешным входом. */
  recordSuccess(_ip: string | undefined, username: string): void {
    this.byUser.clear(normalizeUser(username));
  }
}
