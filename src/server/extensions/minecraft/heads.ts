// Головы скинов. Браузер никогда не обращается к Mojang сам (иначе пришлось бы открыть внешним сайтам img-src в политике безопасности
// и показывать им, кто смотрит панель): картинку получает сервер панели, обрезает голову из скина и отдаёт как свой PNG.
// Скачанные скины кэшируются на сутки, «нет такого игрока» — на 10 минут (чтобы не нагружать Mojang повторными запросами).

import fs from 'node:fs';
import path from 'node:path';
import { UserError } from '../../common/errors.ts';
import { decodePng, encodePng, renderHead } from './png.ts';
import { PLAYER_NAME, mojangUuid } from './uuid.ts';

const MAX_SKIN_BYTES = 256 * 1024;
const SKIN_TTL_MS = 24 * 3_600_000;
const MISSING_TTL_MS = 10 * 60_000;
const FAILURE_TTL_MS = 60_000;
export const HEAD_SIZES = [16, 32, 48, 64, 96, 128];

/**
 * Адрес скина берётся из ответа внешнего сервера — доверять ему нельзя: допускается только хранилище текстур Mojang и только адрес вида /texture/<хеш>.
 * Mojang отдаёт его как http://textures.minecraft.net/texture/… (без «s»), поэтому принимаются оба варианта, но скачивается всегда по https.
 * Строгая проверка «только https» отвергала настоящие ответы Mojang — головы не показывались.
 */
export function trustedSkinUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname !== 'textures.minecraft.net' || url.port || url.username || url.password || url.search || url.hash) return null;
  const hash = /^\/texture\/([0-9a-f]{20,80})$/.exec(url.pathname)?.[1];
  return hash ? `https://textures.minecraft.net/texture/${hash}` : null;
}

/** UUID из запроса: с дефисами или без; всё остальное игнорируется (тогда UUID ищется по нику). */
export function normalizeUuid(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(value) ? value.replace(/-/g, '').toLowerCase() : undefined;
}

export class HeadService {
  private cacheDir: string;
  private fetchFn: typeof fetch;
  private now: () => number;
  private skins = new Map<string, { at: number; png: Buffer | null }>();
  private inflight = new Map<string, Promise<Buffer | null>>();
  /** Недавние сбои (например, Mojang ответил 429): повторять запрос сразу бессмысленно, а лишние запросы только продлевают ограничение. */
  private failures = new Map<string, { at: number; message: string }>();

  constructor(options: { cacheDir: string; fetchFn?: typeof fetch; now?: () => number }) {
    this.cacheDir = options.cacheDir; this.fetchFn = options.fetchFn ?? fetch; this.now = options.now ?? Date.now;
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  private async download(url: string, expect: 'json' | 'png'): Promise<any> {
    const response = await this.fetchFn(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (response.status === 204 || response.status === 404) return null;
    if (!response.ok) throw new Error(`ответ ${response.status}`);
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > MAX_SKIN_BYTES) throw new Error('слишком большой ответ');
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > MAX_SKIN_BYTES) throw new Error('слишком большой ответ');
    return expect === 'json' ? JSON.parse(body.toString('utf8')) : body;
  }

  /** Скин по UUID: профиль у сервера сессий → адрес текстуры → PNG. */
  private async skinByUuid(id: string): Promise<Buffer | null> {
    const session = await this.download(`https://sessionserver.mojang.com/session/minecraft/profile/${id}`, 'json');
    const encoded = session?.properties?.find((item: { name?: string }) => item.name === 'textures')?.value;
    if (typeof encoded !== 'string') return null;
    const textures = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    const url = trustedSkinUrl(textures?.textures?.SKIN?.url);
    return url ? this.download(url, 'png') : null; // у игрока без своего скина текстуры нет — это не ошибка
  }

  /** Сначала по известному UUID (из белого списка сервера — один запрос вместо трёх), затем по нику (игрок «настоящий», а сервер в офлайн-режиме). */
  private async fetchSkin(name: string, knownId?: string): Promise<Buffer | null> {
    if (knownId) { const skin = await this.skinByUuid(knownId); if (skin) return skin; }
    const found = await mojangUuid(name, this.fetchFn);
    const id = found?.replace(/-/g, '').toLowerCase();
    return id && id !== knownId ? this.skinByUuid(id) : null;
  }

  private async skin(name: string, knownId?: string): Promise<Buffer | null> {
    const key = name.toLowerCase();
    const cached = this.skins.get(key);
    if (cached && this.now() - cached.at < (cached.png ? SKIN_TTL_MS : MISSING_TTL_MS)) return cached.png;
    const file = path.join(this.cacheDir, `${key.replace(/^\./, '_')}.png`);
    try { const stat = fs.statSync(file); if (this.now() - stat.mtimeMs < SKIN_TTL_MS) { const png = fs.readFileSync(file); this.skins.set(key, { at: this.now(), png }); return png; } } catch { /* в кэше на диске нет */ }
    const failed = this.failures.get(key);
    if (failed && this.now() - failed.at < FAILURE_TTL_MS) throw new Error(failed.message);
    const running = this.inflight.get(key);
    if (running) return running;
    const job = (async () => {
      let png: Buffer | null;
      try { png = await this.fetchSkin(name, knownId); } catch (error) { this.failures.set(key, { at: this.now(), message: (error as Error).message }); throw error; }
      this.failures.delete(key);
      this.skins.set(key, { at: this.now(), png });
      if (this.skins.size > 500) this.skins.delete(this.skins.keys().next().value as string);
      if (png) fs.writeFileSync(file, png);
      return png;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  /** uuid — необязательный UUID игрока, если панель его уже знает (так надёжнее, чем искать по нику). */
  async head(name: unknown, size: unknown, uuid?: unknown): Promise<Buffer> {
    if (typeof name !== 'string' || !PLAYER_NAME.test(name)) throw new UserError('Недопустимый ник', 400, 'invalid_name');
    const pixels = Number(size);
    if (!HEAD_SIZES.includes(pixels)) throw new UserError(`Размер: ${HEAD_SIZES.join(', ')}`, 400, 'invalid_request');
    let skin: Buffer | null;
    try { skin = await this.skin(name, normalizeUuid(uuid)); } catch (error) { throw new UserError(`Не удалось получить скин: ${(error as Error).message}`, 502, 'mojang_unavailable'); }
    if (!skin) throw new UserError('Скин игрока не найден', 404, 'not_found');
    try { return encodePng(renderHead(decodePng(skin), pixels / 8)); } catch (error) { throw new UserError(`Скин нельзя разобрать: ${(error as Error).message}`, 502, 'bad_skin'); }
  }
}
