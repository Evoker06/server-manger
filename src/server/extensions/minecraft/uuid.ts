// UUID игроков. На серверах с online-mode=false UUID вычисляется из ника по правилу самого Minecraft («OfflinePlayer:ник»,
// MD5, версия 3). На серверах с online-mode=true он выдаётся Mojang, и узнать его можно только запросом к их серверу.

import crypto from 'node:crypto';

export const PLAYER_NAME = /^\.?[A-Za-z0-9_]{1,16}$/; // «.» в начале — игроки Bedrock через Floodgate

export function offlineUuid(name: string): string {
  const hash = crypto.createHash('md5').update(`OfflinePlayer:${name}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x30; // версия 3
  hash[8] = (hash[8] & 0x3f) | 0x80; // вариант IETF
  return dashed(hash.toString('hex'));
}

export function dashed(hex: string): string {
  const clean = hex.replace(/-/g, '').toLowerCase();
  return `${clean.slice(0, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}-${clean.slice(16, 20)}-${clean.slice(20)}`;
}

/** Адреса, по которым Mojang отдаёт UUID по нику: актуальный и прежний. Если один недоступен или изменился, работает второй. */
const MOJANG_LOOKUP = [
  (name: string) => `https://api.minecraftservices.com/minecraft/profile/lookup/name/${encodeURIComponent(name)}`,
  (name: string) => `https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(name)}`,
];

/** UUID «настоящего» игрока от Mojang. null — такого ника нет; ошибка сети пробрасывается (после попытки по обоим адресам). */
export async function mojangUuid(name: string, fetchFn: typeof fetch = fetch): Promise<string | null> {
  let failure: Error | null = null;
  for (const urlFor of MOJANG_LOOKUP) {
    try {
      const response = await fetchFn(urlFor(name), { signal: AbortSignal.timeout(8000), redirect: 'error' });
      if (response.status === 204 || response.status === 404) return null; // «такого ника нет» — ответ окончательный
      if (!response.ok) throw new Error(`Mojang ответил кодом ${response.status}`);
      const data = await response.json() as { id?: string };
      if (typeof data.id === 'string' && /^[0-9a-f]{32}$/i.test(data.id)) return dashed(data.id);
      throw new Error('Mojang вернул непонятный ответ');
    } catch (error) { failure = error as Error; }
  }
  throw failure ?? new Error('Mojang недоступен');
}
