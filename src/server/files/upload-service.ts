// Загрузка файлов частями с докачкой. Рассчитана на файлы до сотен гигабайт и плохую связь.
//
// Почему не «один длинный запрос»: обрыв на 99% заставил бы начинать сначала, а прокси и браузеры ограничивают время одного запроса.
// Как это устроено:
//   1. POST   /api/uploads            — «создать загрузку»: проверяются имя, размер, место на диске, права; создаётся временный файл.
//   2. PUT    /api/uploads/<id>/chunk?offset=N — отправить очередную часть (по умолчанию 16 МБ). Части принимаются строго по порядку:
//                                      часть записывается в файл, и только после полной записи «принято байт» увеличивается.
//   3. GET    /api/uploads/<id>       — сколько принято (так загрузку продолжают после обрыва, в том числе после перезапуска панели).
//   4. POST   /api/uploads/<id>/complete — проверить итог (размер, при желании SHA-256) и атомарно переименовать в настоящее имя.
//   5. DELETE /api/uploads/<id>       — отменить и удалить временное.
// Временный файл лежит В ТОЙ ЖЕ ПАПКЕ, куда загружаем (.sm-upload-<id>.part): так переименование мгновенное даже для 500 ГБ,
// а свободное место проверяется на нужном диске. Состояние хранится в папке uploadRoot (JSON), поэтому переживает перезапуск.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingHttpHeaders } from 'node:http';
import type { Readable } from 'node:stream';
import type { Db } from '../db/database.ts';
import { UserError } from '../common/errors.ts';
import { writeJsonAtomic } from '../config/config-store.ts';
import { assertValidName } from './file-manager.ts';
import type { PathGuard, Scope, UserLike } from './path-guard.ts';
import { describeFsError } from './path-guard.ts';

export interface UploadLimits {
  maxFileBytes: number;
  chunkBytes: number;
  minFreeBytes: number;
  sessionHours: number;
  maxActivePerUser: number;
  stallMs: number;
}

export interface UploadServiceDeps {
  pathGuard: PathGuard;
  uploadRoot: string;
  limits: UploadLimits;
  audit: (username: string, action: string, details: string, ip?: string) => void;
  now?: () => number;
  /** Свободное место в папке; подменяется в тестах. */
  freeSpace?: (dir: string) => Promise<number>;
  platform?: string;
}

interface Session {
  id: string;
  userId: number;
  username: string;
  scope?: Scope;
  name: string;
  size: number;
  received: number;
  overwrite: boolean;
  sha256?: string;
  partPath: string;
  targetPath: string;
  /** Путь к цели относительно корня области — для журнала и ответа. */
  targetRelative: string;
  createdAt: number;
  updatedAt: number;
}

export type ChunkRequest = Readable & { headers: IncomingHttpHeaders; destroy(error?: Error): unknown };

type Actor = UserLike & { id: number; username: string };

const ID_PATTERN = /^[0-9a-f]{32}$/;

export class UploadService {
  private deps: UploadServiceDeps;
  private now: () => number;
  private busy = new Set<string>();

  constructor(deps: UploadServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    fs.mkdirSync(deps.uploadRoot, { recursive: true });
  }

  private metaPath(id: string): string { return path.join(this.deps.uploadRoot, `${id}.json`); }

  private load(user: Actor, id: unknown): Session {
    // Чужая и несуществующая загрузка выглядят одинаково: нельзя узнать, существует ли чужой идентификатор
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new UserError('Загрузка не найдена', 404, 'not_found');
    let session: Session;
    try { session = JSON.parse(fs.readFileSync(this.metaPath(id), 'utf8')); } catch { throw new UserError('Загрузка не найдена или уже завершена', 404, 'not_found'); }
    if (session.userId !== user.id) throw new UserError('Загрузка не найдена', 404, 'not_found');
    return session;
  }

  private save(session: Session): void {
    session.updatedAt = this.now();
    writeJsonAtomic(this.metaPath(session.id), session);
  }

  private allSessions(): Session[] {
    const result: Session[] = [];
    for (const name of fs.readdirSync(this.deps.uploadRoot)) {
      if (!name.endsWith('.json')) continue;
      try { result.push(JSON.parse(fs.readFileSync(path.join(this.deps.uploadRoot, name), 'utf8'))); } catch { /* повреждённый файл состояния пропускаем */ }
    }
    return result;
  }

  private async freeSpace(dir: string): Promise<number> {
    if (this.deps.freeSpace) return this.deps.freeSpace(dir);
    const stats = await fs.promises.statfs(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  }

  async create(user: Actor, input: { scope?: Scope; path?: string; name: unknown; size: unknown; overwrite?: boolean; sha256?: unknown }): Promise<{ id: string; chunkSize: number; received: number; size: number }> {
    const { limits, pathGuard } = this.deps;
    const name = assertValidName(input.name, this.deps.platform);
    const size = input.size;
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) throw new UserError('Укажите размер файла в байтах', 400, 'invalid_request');
    if (size > limits.maxFileBytes) throw new UserError(`Файл слишком большой: предел ${Math.floor(limits.maxFileBytes / 1073741824)} ГБ (настройка limits.maxFileGb)`, 413, 'file_too_large');
    let sha256: string | undefined;
    if (input.sha256 !== undefined) {
      if (typeof input.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(input.sha256)) throw new UserError('Контрольная сумма SHA-256 — 64 шестнадцатеричных символа', 400, 'invalid_request');
      sha256 = input.sha256.toLowerCase();
    }

    const root = path.resolve(pathGuard.resolveRoot(input.scope, user));
    const dir = pathGuard.resolveInside(root, input.path ?? '');
    let dirStats: fs.Stats;
    try { dirStats = await fs.promises.stat(dir); } catch { throw new UserError('Папка назначения не найдена', 404, 'not_found'); }
    if (!dirStats.isDirectory()) throw new UserError('Путь назначения — не папка', 400, 'not_a_directory');
    const target = pathGuard.resolveInside(root, path.relative(root, path.join(dir, name)));

    let existing: fs.Stats | null = null;
    try { existing = await fs.promises.stat(target); } catch { /* файла нет — хорошо */ }
    if (existing?.isDirectory()) throw new UserError('На этом месте уже есть папка', 409, 'exists');
    if (existing && !input.overwrite) throw new UserError('Файл с таким именем уже существует', 409, 'exists', { size: existing.size });

    if (this.allSessions().filter(session => session.userId === user.id).length >= limits.maxActivePerUser) {
      throw new UserError(`Слишком много незавершённых загрузок (не больше ${limits.maxActivePerUser}). Завершите или отмените лишние.`, 429, 'too_many_uploads');
    }
    const free = await this.freeSpace(dir);
    if (free - size < limits.minFreeBytes) {
      throw new UserError(`Недостаточно места на диске: нужно ${Math.ceil(size / 1048576)} МБ, свободно ${Math.floor(free / 1048576)} МБ (должно остаться не менее ${Math.floor(limits.minFreeBytes / 1048576)} МБ)`, 507, 'insufficient_storage');
    }

    const id = crypto.randomBytes(16).toString('hex');
    const partPath = path.join(dir, `.sm-upload-${id}.part`);
    try { await (await fs.promises.open(partPath, 'wx')).close(); } catch (error) { throw new UserError(describeFsError(error), 400, 'create_failed'); }
    const now = this.now();
    this.save({
      id, userId: user.id, username: user.username, scope: input.scope, name, size, received: 0, overwrite: !!input.overwrite, sha256,
      partPath, targetPath: target, targetRelative: path.relative(root, target).split(path.sep).join('/'), createdAt: now, updatedAt: now,
    });
    return { id, chunkSize: limits.chunkBytes, received: 0, size };
  }

  status(user: Actor, id: unknown): { received: number; size: number; name: string; chunkSize: number } {
    const session = this.load(user, id);
    return { received: session.received, size: session.size, name: session.name, chunkSize: this.deps.limits.chunkBytes };
  }

  /** Принимает очередную часть. Состояние «принято» меняется только после ПОЛНОЙ записи части — оборванная часть безопасно перезаписывается. */
  async writeChunk(user: Actor, id: unknown, offset: number, req: ChunkRequest): Promise<{ received: number }> {
    const session = this.load(user, id);
    const { limits } = this.deps;
    if (this.busy.has(session.id)) throw new UserError('Предыдущая часть этой загрузки ещё принимается', 409, 'chunk_in_progress');
    if (offset !== session.received) throw new UserError('Часть пришла не по порядку: сервер ожидает другое смещение', 409, 'offset_mismatch', { received: session.received });

    const declared = Number(req.headers['content-length']);
    if (!Number.isInteger(declared) || declared < 0) throw new UserError('Нужен заголовок Content-Length', 400, 'length_required');
    if (declared > limits.chunkBytes) throw new UserError(`Часть слишком большая (не больше ${limits.chunkBytes} байт)`, 413, 'chunk_too_large');
    if (offset + declared > session.size) throw new UserError('Часть выходит за объявленный размер файла', 413, 'exceeds_size');

    this.busy.add(session.id);
    try {
      const written = await this.receive(req, session.partPath, offset, declared);
      session.received = offset + written;
      this.save(session);
      return { received: session.received };
    } finally {
      this.busy.delete(session.id);
    }
  }

  private async receive(req: ChunkRequest, partPath: string, offset: number, expected: number): Promise<number> {
    let handle: fs.promises.FileHandle;
    try { handle = await fs.promises.open(partPath, 'r+'); } catch { throw new UserError('Временный файл загрузки пропал: начните загрузку заново', 410, 'part_missing'); }
    try {
      let written = 0;
      await new Promise<void>((resolve, reject) => {
        let finished = false;
        const done = (error?: Error) => { if (finished) return; finished = true; clearTimeout(timer); error ? reject(error) : resolve(); };
        // Если байты перестали приходить, часть считается оборванной: без этого зависший клиент занимал бы загрузку бесконечно
        const stall = () => { req.destroy(); done(new UserError('Передача части зависла: байты перестали приходить', 408, 'upload_stalled')); };
        let timer = setTimeout(stall, this.deps.limits.stallMs);
        const touch = () => { clearTimeout(timer); timer = setTimeout(stall, this.deps.limits.stallMs); };

        // Записи идут строго по очереди (цепочка pending). Конец потока ('end') может прийти, пока последняя порция ещё пишется на диск,
        // поэтому «часть принята» объявляется только после завершения всей цепочки записей.
        let pending: Promise<void> = Promise.resolve();
        req.on('data', (chunk: Buffer) => {
          touch();
          req.pause(); // не читаем дальше, пока эта порция не записана на диск (обратное давление)
          pending = pending.then(async () => {
            const { bytesWritten } = await handle.write(chunk, 0, chunk.length, offset + written);
            written += bytesWritten;
            if (!finished) req.resume();
          });
          pending.catch(error => done(error)); // ошибка записи (например, диск заполнен) прекращает приём части
        });
        req.once('end', () => { pending.then(() => done(), error => done(error)); });
        // Обрыв клиентом (закрыл вкладку, пропала связь) — ожидаемая ситуация, а не ошибка сервера
        req.once('error', () => done(new UserError('Передача оборвана', 400, 'incomplete_chunk')));
        req.once('close', () => { if (!finished && !req.readableEnded) done(new UserError('Передача оборвана', 400, 'incomplete_chunk')); });
      });
      if (written !== expected) throw new UserError(`Часть принята не полностью (${written} из ${expected} байт)`, 400, 'incomplete_chunk');
      return written;
    } catch (error) {
      if (error instanceof UserError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new UserError('Недостаточно места на диске', 507, 'insufficient_storage');
      throw error;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async complete(user: Actor, id: unknown, input: { sha256?: unknown } = {}, ip?: string): Promise<{ path: string; size: number }> {
    const session = this.load(user, id);
    if (session.received !== session.size) throw new UserError(`Загружено ${session.received} из ${session.size} байт`, 409, 'incomplete', { received: session.received });
    if (this.busy.has(session.id)) throw new UserError('Часть ещё принимается', 409, 'chunk_in_progress');

    const expectedHash = typeof input.sha256 === 'string' ? input.sha256.toLowerCase() : session.sha256;
    if (expectedHash) {
      const actual = await hashFile(session.partPath);
      if (actual !== expectedHash) throw new UserError('Контрольная сумма не совпала: файл повреждён при передаче. Загрузите заново.', 400, 'checksum_mismatch');
    }

    // Путь проверяется ещё раз: за время загрузки папку могли удалить или заменить
    const { pathGuard } = this.deps;
    const root = path.resolve(pathGuard.resolveRoot(session.scope, user));
    const target = pathGuard.resolveInside(root, path.relative(root, session.targetPath));
    let existing: fs.Stats | null = null;
    try { existing = await fs.promises.stat(target); } catch { /* нет — хорошо */ }
    if (existing?.isDirectory()) throw new UserError('На этом месте появилась папка', 409, 'exists');
    if (existing && !session.overwrite) throw new UserError('Пока шла загрузка, файл с таким именем уже появился', 409, 'exists');

    try {
      const fd = await fs.promises.open(session.partPath, 'r+');
      try { await fd.sync(); } finally { await fd.close(); } // данные должны быть на диске ДО переименования
      await fs.promises.rename(session.partPath, target);
    } catch (error) {
      throw new UserError(describeFsError(error), 409, 'complete_failed');
    }
    fs.rmSync(this.metaPath(session.id), { force: true });
    this.deps.audit(user.username, 'file_upload', `${session.targetRelative} (${session.size} байт)`, ip);
    return { path: session.targetRelative, size: session.size };
  }

  abort(user: Actor, id: unknown): void {
    const session = this.load(user, id);
    fs.rmSync(session.partPath, { force: true });
    fs.rmSync(this.metaPath(session.id), { force: true });
  }

  /** Удаляет брошенные загрузки (старше uploadSessionHours) вместе с временными файлами. Возвращает их число. */
  cleanupExpired(): number {
    const limit = this.now() - this.deps.limits.sessionHours * 3600_000;
    let removed = 0;
    for (const session of this.allSessions()) {
      if (session.updatedAt >= limit) continue;
      fs.rmSync(session.partPath, { force: true });
      fs.rmSync(this.metaPath(session.id), { force: true });
      removed++;
    }
    return removed;
  }
}

async function hashFile(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
