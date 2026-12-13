// Сторона ГЛАВНОЙ ПАНЕЛИ: список подключённых серверов (агентов), проверка связи и передача запросов агентам.
//
// Принципы (ARCHITECTURE.md, §4):
//  - ошибка или обрыв одного агента превращается в СТАТУС этого агента и никак не влияет на панель и на остальных;
//  - запросы к агенту подписываются (agents/signing.ts) от имени текущего пользователя и с явным списком его прав;
//  - данные разных серверов не смешиваются: каждый запрос идёт в адрес конкретного агента, ответ не кэшируется;
//  - обычный пользователь видит только назначенные ему серверы (таблица user_nodes), администратор — все;
//  - секрет пары хранится в базе и наружу не отдаётся никогда.

import http from 'node:http';
import https from 'node:https';
import { UserError } from '../common/errors.ts';
import type { Db } from '../db/database.ts';
import type { Logger } from '../http/http-utils.ts';
import type { RouteContext } from '../http/router.ts';
import type { AuthUser } from '../security/auth-service.ts';
import { STREAM, buildHeaders } from './signing.ts';

export interface NodeRow { id: number; name: string; url: string; token: string; agent_id: string | null; created_at: string }
export type NodeState = 'connected' | 'reconnecting' | 'offline' | 'unknown';
export interface AgentInfo { id: string; name: string; hostname: string; platform: string; arch: string; version: string; uptimeSeconds: number; paired: boolean }
export interface NodeStatus { state: NodeState; lastSeen: number | null; latencyMs: number | null; error: string | null; info: AgentInfo | null }

const MAX_JSON_BODY = 8 * 1024 * 1024;
const PROXY_IDLE_MS = 120_000;
const FORWARDED_RESPONSE_HEADERS = ['content-type', 'content-length', 'content-disposition', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'cache-control', 'retry-after', 'allow'];
const DROPPED_REQUEST_HEADERS = new Set(['host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'cookie', 'authorization', 'origin', 'referer', 'content-length', 'accept-encoding', 'forwarded', 'expect']);

/** Сетевая ошибка простыми словами: что проверить. */
export function explainNetworkError(error: NodeJS.ErrnoException): string {
  if (error.code === 'ECONNREFUSED') return 'компьютер отвечает, но порт закрыт: панель на нём не запущена, указан не тот порт или она слушает только 127.0.0.1 (нужно server.host = 0.0.0.0)';
  if (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN') return 'компьютер с таким именем не найден — проверьте адрес';
  if (error.code === 'EHOSTUNREACH' || error.code === 'ENETUNREACH' || error.code === 'ETIMEDOUT' || /таймаут/.test(error.message)) return 'нет ответа: проверьте адрес, включён ли компьютер, брандмауэр Windows и проброс порта на роутере';
  return error.message;
}

export function normalizeNodeUrl(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) throw new UserError('Укажите адрес агента, например http://192.168.1.20:3001', 400, 'invalid_request');
  let url: URL;
  try { url = new URL(/^[a-z]+:\/\//i.test(input.trim()) ? input.trim() : `http://${input.trim()}`); } catch { throw new UserError('Адрес агента записан неверно. Пример: http://192.168.1.20:3001', 400, 'invalid_request'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UserError('Адрес агента должен начинаться с http:// или https://', 400, 'invalid_request');
  if (url.username || url.password) throw new UserError('В адресе агента не должно быть логина и пароля', 400, 'invalid_request');
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) throw new UserError('Укажите адрес без пути, только компьютер и порт', 400, 'invalid_request');
  return url.origin;
}

export interface NodeManagerOptions {
  db: Db;
  logger: Logger;
  audit: (username: string, action: string, details: string, ip?: string) => void;
  /** Сообщение о смене состояния (уведомления). */
  onStateChange?: (node: NodeRow, from: NodeState, to: NodeState) => void;
  now?: () => number;
}

export class NodeManager {
  private opts: NodeManagerOptions;
  private states = new Map<number, NodeStatus & { failures: number; nextCheck: number }>();
  private timer: NodeJS.Timeout | null = null;
  private checking = new Set<number>();
  private now: () => number;

  constructor(options: NodeManagerOptions) { this.opts = options; this.now = options.now ?? Date.now; }

  /* ---------- хранение и доступ ---------- */

  rows(): NodeRow[] { return this.opts.db.prepare('SELECT * FROM nodes ORDER BY id').all() as unknown as NodeRow[]; }

  get(id: number): NodeRow {
    const row = this.opts.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as NodeRow | undefined;
    if (!row) throw new UserError('Сервер не найден', 404, 'not_found');
    return row;
  }

  canAccess(user: AuthUser, nodeId: number): boolean {
    if (user.role === 'admin') return true;
    return !!this.opts.db.prepare('SELECT 1 FROM user_nodes WHERE user_id = ? AND node = ?').get(user.id, String(nodeId));
  }

  /** Описание для интерфейса. Секрет и подробности подключения не попадают сюда никогда. */
  view(node: NodeRow) {
    const state = this.states.get(node.id);
    return { id: node.id, name: node.name, url: node.url, agentId: node.agent_id, status: { state: state?.state ?? 'unknown', lastSeen: state?.lastSeen ?? null, latencyMs: state?.latencyMs ?? null, error: state?.error ?? null, info: state?.info ?? null } };
  }

  listFor(user: AuthUser) { return this.rows().filter(node => this.canAccess(user, node.id)).map(node => this.view(node)); }

  /* ---------- подключение ---------- */

  private async pairRequest(url: string, code: unknown): Promise<{ agentId: string; name: string; secret: string; version: string }> {
    if (typeof code !== 'string' || !code.trim()) throw new UserError('Введите код подключения, который показывает агент', 400, 'invalid_request');
    let response: { status: number; json: any };
    try { response = await this.plainJson(url, '/agent/v2/pair', { code: code.trim() }); } catch (error) {
      throw new UserError(`Не удалось связаться с агентом по адресу ${url}: ${explainNetworkError(error as Error)}`, 502, 'node_unreachable');
    }
    if (response.status !== 200) throw new UserError(response.json?.error?.message ?? `Агент ответил кодом ${response.status}`, response.status === 429 ? 429 : response.status === 404 ? 404 : 400, response.json?.error?.code ?? 'pair_failed');
    const data = response.json;
    if (!data || typeof data.secret !== 'string' || !/^[0-9a-f]{64}$/.test(data.secret) || typeof data.agentId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(data.agentId)) throw new UserError('Агент вернул непонятный ответ — возможно, это не агент Server Manager 2', 502, 'bad_agent_reply');
    return { agentId: data.agentId, name: String(data.name ?? '').slice(0, 100), secret: data.secret, version: String(data.version ?? '') };
  }

  /** Проверка адреса до ввода кода: кто там отвечает и ждёт ли он подключения. */
  async probe(input: unknown): Promise<{ url: string; name: string; platform: string; version: string; paired: boolean; codeActive: boolean }> {
    const url = normalizeNodeUrl(input);
    let response: { status: number; json: any };
    try { response = await this.requestJson(url, 'GET', '/agent/v2/hello', null, {}, 6000); } catch (error) {
      throw new UserError(`${url}: ${explainNetworkError(error as Error)}`, 502, 'node_unreachable');
    }
    const data = response.json;
    if (response.status !== 200 || data?.product !== 'server-manager') throw new UserError(`По адресу ${url} кто-то отвечает, но это не агент: режим агента выключен, версия панели на том компьютере старая или указан не тот порт`, 400, 'bad_agent_reply');
    return { url, name: String(data.name ?? '').slice(0, 100), platform: String(data.platform ?? ''), version: String(data.version ?? ''), paired: !!data.paired, codeActive: !!data.codeActive };
  }

  async add(input: { url: unknown; code: unknown; name?: unknown }): Promise<NodeRow> {
    const url = normalizeNodeUrl(input.url);
    if (this.rows().length >= 100) throw new UserError('Серверов не больше 100', 409, 'too_many_nodes');
    if (this.rows().some(node => node.url === url)) throw new UserError('Этот адрес уже подключён', 409, 'conflict');
    const pairing = await this.pairRequest(url, input.code);
    if (this.rows().some(node => node.agent_id === pairing.agentId)) throw new UserError('Этот агент уже подключён под другим адресом', 409, 'conflict');
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 100) : pairing.name || url;
    const result = this.opts.db.prepare('INSERT INTO nodes (name, url, token, agent_id) VALUES (?, ?, ?, ?)').run(name, url, pairing.secret, pairing.agentId);
    const node = this.get(Number(result.lastInsertRowid));
    void this.check(node.id);
    return node;
  }

  /** Новый код для уже добавленного сервера (переустановили агента или у компьютера сменился адрес). */
  async repair(id: number, code: unknown, address?: unknown): Promise<NodeRow> {
    const node = this.get(id);
    const url = typeof address === 'string' && address.trim() ? normalizeNodeUrl(address) : node.url;
    if (this.rows().some(other => other.id !== id && other.url === url)) throw new UserError('Этот адрес уже подключён', 409, 'conflict');
    const pairing = await this.pairRequest(url, code);
    if (this.rows().some(other => other.id !== id && other.agent_id === pairing.agentId)) throw new UserError('Этот агент уже подключён под другим адресом', 409, 'conflict');
    this.opts.db.prepare('UPDATE nodes SET url = ?, token = ?, agent_id = ? WHERE id = ?').run(url, pairing.secret, pairing.agentId, id);
    this.states.delete(id);
    void this.check(id);
    return this.get(id);
  }

  rename(id: number, name: unknown): NodeRow {
    if (typeof name !== 'string' || !name.trim() || name.length > 100) throw new UserError('Название: от 1 до 100 символов', 400, 'invalid_request');
    this.get(id);
    this.opts.db.prepare('UPDATE nodes SET name = ? WHERE id = ?').run(name.trim(), id);
    return this.get(id);
  }

  async remove(id: number): Promise<void> {
    const node = this.get(id);
    // Сообщаем агенту, что он отключён (он сменит секрет); недоступный агент удаляется всё равно
    try { await this.signedJson(node, 'POST', '/agent/v2/unpair', {}, 'панель', []); } catch { /* агент недоступен — не мешаем удалению */ }
    this.opts.db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
    this.states.delete(id);
  }

  /* ---------- запросы к агенту ---------- */

  private plainJson(url: string, target: string, body: unknown, timeoutMs = 10_000): Promise<{ status: number; json: any }> {
    return this.requestJson(url, 'POST', target, JSON.stringify(body), {}, timeoutMs);
  }

  private requestJson(url: string, method: string, target: string, body: string | null, extraHeaders: Record<string, string>, timeoutMs: number): Promise<{ status: number; json: any }> {
    return new Promise((resolve, reject) => {
      const base = new URL(url);
      const payload = body === null ? null : Buffer.from(body);
      const request = (base.protocol === 'https:' ? https : http).request({
        hostname: base.hostname, port: base.port || undefined, path: target, method, timeout: timeoutMs,
        headers: { ...extraHeaders, ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}) },
      }, response => {
        const chunks: Buffer[] = []; let total = 0;
        response.on('data', (chunk: Buffer) => { total += chunk.length; if (total <= 1024 * 1024) chunks.push(chunk); });
        response.on('end', () => { let json: unknown; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* не JSON */ } resolve({ status: response.statusCode ?? 0, json }); });
        response.on('error', reject);
      });
      request.on('timeout', () => request.destroy(new Error('нет ответа (таймаут)')));
      request.on('error', reject);
      if (payload) request.write(payload);
      request.end();
    });
  }

  signedJson(node: NodeRow, method: string, target: string, body: unknown, user: string, permissions: Iterable<string>, timeoutMs = 10_000) {
    const payload = body === undefined || body === null || method === 'GET' ? null : Buffer.from(JSON.stringify(body));
    const headers = buildHeaders({ agentId: node.agent_id ?? '', secret: node.token, method, target, body: payload, user, permissions });
    return this.requestJson(node.url, method, target, payload ? payload.toString('utf8') : null, headers, timeoutMs);
  }

  /* ---------- состояние ---------- */

  status(id: number): NodeStatus { const state = this.states.get(id); return { state: state?.state ?? 'unknown', lastSeen: state?.lastSeen ?? null, latencyMs: state?.latencyMs ?? null, error: state?.error ?? null, info: state?.info ?? null }; }

  /** Проверка связи с одним сервером. Никогда не бросает исключений: итог — состояние. */
  async check(id: number): Promise<NodeStatus> {
    let node: NodeRow;
    try { node = this.get(id); } catch { return { state: 'unknown', lastSeen: null, latencyMs: null, error: null, info: null }; }
    if (this.checking.has(id)) return this.status(id);
    this.checking.add(id);
    const previous = this.states.get(id);
    const before = previous?.state ?? 'unknown';
    let next: NodeStatus & { failures: number; nextCheck: number };
    try {
      const started = this.now();
      const response = await this.signedJson(node, 'GET', '/agent/v2/info', null, 'панель', [], 8000);
      if (response.status === 200 && response.json?.id) {
        next = { state: 'connected', lastSeen: this.now(), latencyMs: this.now() - started, error: null, info: response.json as AgentInfo, failures: 0, nextCheck: this.now() + 15_000 };
      } else {
        const message = response.json?.error?.message ?? `Агент ответил кодом ${response.status}`;
        throw new Error(response.status === 401 ? `${message}. Возможно, агент подключён к другой панели — подключите его заново` : message);
      }
    } catch (error) {
      const failures = (previous?.failures ?? 0) + 1;
      next = { state: failures >= 3 ? 'offline' : 'reconnecting', lastSeen: previous?.lastSeen ?? null, latencyMs: null, error: (error as Error).message, info: previous?.info ?? null, failures, nextCheck: this.now() + Math.min(60_000, 5_000 * 2 ** (failures - 1)) };
    } finally { this.checking.delete(id); }
    this.states.set(id, next);
    if (before !== next.state && (next.state === 'offline' || (next.state === 'connected' && (before === 'offline' || before === 'reconnecting')))) {
      try { this.opts.onStateChange?.(node, before, next.state); } catch (error) { this.opts.logger.warn(`Уведомление о сервере не отправлено: ${(error as Error).message}`); }
    }
    return this.status(id);
  }

  start(tickMs = 5_000): void {
    if (this.timer) return;
    const tick = () => { for (const node of this.rows()) { const state = this.states.get(node.id); if (!state || state.nextCheck <= this.now()) void this.check(node.id); } };
    this.timer = setInterval(tick, tickMs); this.timer.unref();
    tick();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /* ---------- прокси ---------- */

  /** Передаёт запрос пользователя агенту и возвращает ответ потоком (скачивание файлов, загрузка частями, JSON). */
  async proxy(node: NodeRow, context: RouteContext, target: string): Promise<void> {
    const { req, res } = context;
    const user = context.user as AuthUser;
    const method = (req.method ?? 'GET').toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD' && (Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined);
    let body: Buffer | typeof STREAM | null = null;
    let length = 0;
    if (hasBody) {
      if (String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/octet-stream')) {
        length = Number(req.headers['content-length']);
        if (!Number.isInteger(length) || length < 0) throw new UserError('Для передачи данных нужна длина запроса', 411, 'length_required');
        body = STREAM;
      } else {
        const chunks: Buffer[] = []; let total = 0;
        for await (const chunk of req) { total += (chunk as Buffer).length; if (total > MAX_JSON_BODY) throw new UserError('Слишком большой запрос', 413, 'payload_too_large'); chunks.push(chunk as Buffer); }
        body = Buffer.concat(chunks); length = body.length;
      }
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || DROPPED_REQUEST_HEADERS.has(name) || name.startsWith('x-sm-') || name.startsWith('x-forwarded-') || name.startsWith('sec-')) continue;
      headers[name] = Array.isArray(value) ? value.join(', ') : value;
    }
    Object.assign(headers, buildHeaders({ agentId: node.agent_id ?? '', secret: node.token, method, target, body, contentLength: length, user: user.username, permissions: user.permissions }));
    if (body !== null) headers['content-length'] = String(length);

    const base = new URL(node.url);
    await new Promise<void>((resolve, reject) => {
      const upstream = (base.protocol === 'https:' ? https : http).request({ hostname: base.hostname, port: base.port || undefined, path: target, method, headers }, response => {
        res.statusCode = response.statusCode ?? 502;
        for (const name of FORWARDED_RESPONSE_HEADERS) { const value = response.headers[name]; if (value !== undefined) res.setHeader(name, value); }
        response.on('error', error => { res.destroy(error); resolve(); });
        response.on('end', () => resolve());
        response.pipe(res);
      });
      upstream.setTimeout(PROXY_IDLE_MS, () => upstream.destroy(new Error('агент не отвечает (таймаут)')));
      upstream.on('error', error => {
        const state = this.states.get(node.id);
        if (state && state.state === 'connected') this.states.set(node.id, { ...state, state: 'reconnecting', error: error.message, failures: 1, nextCheck: 0 });
        if (res.headersSent) { res.destroy(); resolve(); } else reject(new UserError(`Сервер «${node.name}» недоступен: ${error.message}`, 502, 'node_unreachable'));
      });
      res.on('close', () => { if (!res.writableFinished) upstream.destroy(); }); // браузер закрыл страницу — скачивание на агенте прекращается
      if (body === STREAM) req.pipe(upstream);
      else if (body) upstream.end(body);
      else upstream.end();
    });
    if (method !== 'GET' && method !== 'HEAD' && body !== STREAM) this.opts.audit(user.username, 'node_request', `${node.name}: ${method} ${target.split('?')[0]}`, context.ip);
  }
}
