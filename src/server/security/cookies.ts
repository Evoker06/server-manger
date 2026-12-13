// Cookie входа: HttpOnly (недоступна JavaScript, поэтому украсть её через XSS нельзя) и SameSite=Strict.
// Префикс __Host- (при HTTPS) заставляет браузер принимать cookie только с Secure, Path=/ и без Domain —
// так её нельзя подменить с соседнего поддомена.

export type CookieSecureMode = 'auto' | 'always' | 'never';

export const SESSION_COOKIE = 'sm_session';

export function cookieName(secure: boolean): string {
  return secure ? `__Host-${SESSION_COOKIE}` : SESSION_COOKIE;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    if (name in result) continue; // при повторе действует первая
    const raw = part.slice(index + 1).trim();
    // Битая запись вида %E0%A4%A не должна ронять обработку запроса: берём значение как есть (оно всё равно не окажется настоящим токеном)
    try { result[name] = decodeURIComponent(raw); } catch { result[name] = raw; }
  }
  return result;
}

export function isSecureConnection(mode: CookieSecureMode, connectionIsHttps: boolean): boolean {
  return mode === 'always' ? true : mode === 'never' ? false : connectionIsHttps;
}

export function buildSessionCookie(token: string, options: { secure: boolean; maxAgeSeconds: number }): string {
  const flags = [`${cookieName(options.secure)}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${options.maxAgeSeconds}`];
  if (options.secure) flags.push('Secure');
  return flags.join('; ');
}

export function buildLogoutCookie(secure: boolean): string {
  const flags = [`${cookieName(secure)}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (secure) flags.push('Secure');
  return flags.join('; ');
}

/** Достаёт токен входа из заголовка Cookie (пробует обе формы имени). */
export function sessionTokenFromCookies(header: string | undefined): string | null {
  const cookies = parseCookies(header);
  return cookies[cookieName(true)] || cookies[cookieName(false)] || null;
}
