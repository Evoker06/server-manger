// Защита от CSRF и межсайтового перехвата WebSocket.
//
// Вход в панель хранится в cookie. Браузер прикладывает cookie к любому запросу на адрес панели — в том числе к запросу
// со стороннего сайта, который открыл пользователь. От этого защищает проверка источника запроса:
//  - у запросов, изменяющих данные (POST/PUT/PATCH/DELETE) и у подключений WebSocket браузер всегда добавляет заголовок Origin,
//    его подделать из страницы нельзя;
//  - Origin должен совпадать с адресом самой панели (publicUrl, адрес из заголовка Host или список allowedOrigins).
// Дополнительно cookie выставляется с SameSite=Strict — это вторая, независимая линия защиты.

export interface OriginCheckInput {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  publicUrl: string;
  allowedOrigins: string[];
  /** Запрос авторизован cookie (браузер). Запросы с заголовком Authorization (агенты, скрипты) под CSRF не попадают. */
  usesCookieAuth: boolean;
  /** Подключение по HTTPS (прямое или через прокси, сообщившее X-Forwarded-Proto). */
  secure: boolean;
}

export interface OriginVerdict {
  ok: boolean;
  reason?: string;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const first = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? '';

function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

/** Допустимые адреса панели. Если publicUrl не задан, берётся адрес из заголовка Host. */
export function expectedOrigins(input: Pick<OriginCheckInput, 'headers' | 'publicUrl' | 'allowedOrigins' | 'secure'>): Set<string> {
  const result = new Set<string>();
  const fromConfig = input.publicUrl ? originOf(input.publicUrl) : null;
  if (fromConfig) result.add(fromConfig);
  for (const origin of input.allowedOrigins) {
    const normalized = originOf(origin);
    if (normalized) result.add(normalized);
  }
  if (!fromConfig) {
    const host = first(input.headers.host);
    if (host) result.add(`${input.secure ? 'https' : 'http'}://${host.toLowerCase()}`);
  }
  return result;
}

export function checkRequestOrigin(input: OriginCheckInput, options: { websocket?: boolean } = {}): OriginVerdict {
  // Чтение данных обычным запросом не изменяет ничего, поэтому для него проверка не нужна.
  // WebSocket — исключение: рукопожатие идёт методом GET, но подключение даёт доступ к консолям приложений.
  if (!options.websocket && SAFE_METHODS.has(input.method.toUpperCase())) return { ok: true };
  if (!input.usesCookieAuth) return { ok: true }; // авторизация заголовком не зависит от cookie браузера

  const origin = first(input.headers.origin);
  if (origin) {
    return expectedOrigins(input).has(origin.toLowerCase())
      ? { ok: true }
      : { ok: false, reason: 'Запрос отправлен с другого сайта и отклонён' };
  }
  // Origin нет. Современные браузеры сообщают источник в Sec-Fetch-Site: same-origin = «с этого же сайта».
  const fetchSite = first(input.headers['sec-fetch-site']);
  if (fetchSite === 'same-origin') return { ok: true };
  return { ok: false, reason: 'Не удалось определить источник запроса' };
}
