// Распаковка ZIP-архивов из файлового менеджера (фоновая задача).
//
// Порядок: проверки ДО запуска (формат, число файлов, общий объём, свободное место) → распаковка во ВРЕМЕННУЮ папку рядом →
// только после успеха готовое переносится на место. Поэтому при ошибке, отмене или повреждённом архиве в целевой папке не остаётся
// ничего лишнего. Подробные правила безопасности имён, ссылок и объёма — в archive/extract-entries.ts.
// Форматы определяются по первым байтам файла, а не по расширению:
//  ZIP и TAR (в том числе .tar.gz/.tgz, .tar.xz, .tar.bz2, .tar.zst) — встроенными средствами, 7z и RAR — внешней программой
//  (7-Zip/unrar) с проверками до и после (archive/external-extractor.ts).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { extractEntries } from '../archive/extract-entries.ts';
import { detectFormat, looksLikeTar, openTarStream, readHead, type ArchiveFormat } from '../archive/archive-source.ts';
import { checkListing, extractExternal, findExtractor, listExternal, sanitizeExtracted } from '../archive/external-extractor.ts';
import { extractTar, listTar } from '../archive/tar-extract.ts';
import { ZipError, readZipDirectory, type ZipEntry } from '../archive/zip-reader.ts';
import { UserError } from '../common/errors.ts';
import type { BackgroundJobs } from '../common/jobs.ts';
import { describeFsError, isInside, type PathGuard, type Scope, type UserLike } from './path-guard.ts';

type Actor = UserLike & { id: number; username: string };

export interface ExtractDeps {
  pathGuard: PathGuard;
  jobs: BackgroundJobs;
  audit: (username: string, action: string, details: string, ip?: string) => void;
  maxBytes: number;
  maxFiles: number;
  minFreeBytes: number;
  freeSpace?: (dir: string) => Promise<number>;
  /** Наблюдатель за ходом распаковки; в тестах позволяет остановить её в нужный момент. */
  onProgress?: (files: number) => void | Promise<void>;
  platform?: string;
  /** Разрешена ли распаковка 7z/RAR внешней программой (настройка limits.externalExtractors). */
  externalExtractors?: boolean;
  /** Поиск программы 7-Zip/unrar; в тестах подменяется. */
  findExtractor?: typeof findExtractor;
}

interface Listed { name: string; size: number; isDirectory: boolean }
const formatBytes = (n: number) => (n < 1048576 ? (n / 1024).toFixed(0) + ' КБ' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' МБ' : (n / 1073741824).toFixed(2) + ' ГБ');

/** Если все записи лежат внутри ОДНОЙ верхней папки, возвращает её имя (она будет «снята», чтобы не получилось «сборка/сборка/…»). */
function singleTopFolder(entries: Listed[]): string | null {
  const tops = new Set<string>();
  let nested = false;
  for (const entry of entries) {
    const parts = entry.name.replace(/\\/g, '/').split('/').filter(Boolean);
    if (parts.length === 0) continue;
    tops.add(parts[0]);
    if (parts.length > 1 || entry.isDirectory) nested = true;
  }
  return tops.size === 1 && nested ? [...tops][0] : null;
}

export class ExtractService {
  private deps: ExtractDeps;

  constructor(deps: ExtractDeps) { this.deps = deps; }

  async start(user: Actor, input: { scope?: Scope; path: string; mode?: 'folder' | 'here'; overwrite?: boolean }, ip?: string): Promise<{ job: string }> {
    const { pathGuard } = this.deps;
    const root = path.resolve(pathGuard.resolveRoot(input.scope, user));
    const archive = pathGuard.resolveInside(root, input.path);
    let stats: fs.Stats;
    try { stats = await fs.promises.stat(archive); } catch { throw new UserError('Файл не найден', 404, 'not_found'); }
    if (!stats.isFile()) throw new UserError('Это не файл', 400, 'not_a_file');
    const archiveName = path.basename(archive);
    // Формат — по первым байтам; расширение .zip у файла неизвестного вида означает «это ZIP, но повреждённый» (понятная ошибка ниже)
    const head = await readHead(archive).catch(() => Buffer.alloc(0));
    let format: ArchiveFormat = detectFormat(head);
    if (format === 'unknown') format = /\.zip$/i.test(archiveName) ? 'zip' : looksLikeTar(head) ? 'tar' : 'unknown';
    if (format === 'unknown') throw new UserError('Не удалось определить формат архива. Поддерживаются ZIP, TAR (.tar, .tar.gz, .tar.xz, .tar.bz2, .tar.zst), 7z и RAR.', 415, 'unsupported_format');

    let entries: Listed[];
    let externalTool: Awaited<ReturnType<typeof findExtractor>> = null;
    if (format === 'zip') {
      try { entries = await readZipDirectory(archive, { maxEntries: this.deps.maxFiles }); } catch (error) {
        if (error instanceof ZipError) throw new UserError(`Это не ZIP-архив или он повреждён: ${error.message}`, 400, 'bad_archive');
        throw new UserError(describeFsError(error), 400, 'bad_archive');
      }
    } else if (format === '7z' || format === 'rar') {
      if (this.deps.externalExtractors === false) throw new UserError('Распаковка 7z и RAR отключена в настройках (limits.externalExtractors)', 403, 'extractors_disabled');
      externalTool = await (this.deps.findExtractor ?? findExtractor)(format);
      if (!externalTool) throw new UserError(`Для архивов ${format.toUpperCase()} нужна программа ${format === 'rar' ? '7-Zip или unrar' : '7-Zip'}, а на этом компьютере её не найдено. Установите её (7-zip.org) или распакуйте архив ZIP/TAR.`, 501, 'tool_missing');
      try { entries = checkListing(await listExternal(externalTool, archive), { maxEntries: this.deps.maxFiles, maxBytes: this.deps.maxBytes }); } catch (error) {
        if (error instanceof ZipError) throw new UserError(`${error.message}`, 400, 'bad_archive');
        throw error;
      }
    } else {
      try { entries = (await listTar(() => openTarStream(archive, format), { maxEntries: this.deps.maxFiles, maxBytes: this.deps.maxBytes })).entries; } catch (error) {
        if (error instanceof ZipError) throw new UserError(error.message.includes('превышает допустимый объём') ? `Архив слишком большой: ${error.message}. Предел: ${formatBytes(this.deps.maxBytes)} (настройка limits.maxExtractGb)` : `Это не архив ${format.toUpperCase()} или он повреждён: ${error.message}`, error.message.includes('превышает допустимый объём') ? 413 : 400, error.message.includes('превышает допустимый объём') ? 'archive_too_large' : 'bad_archive');
        throw error;
      }
    }
    const total = entries.filter(entry => !entry.isDirectory).reduce((sum, entry) => sum + entry.size, 0);
    if (total > this.deps.maxBytes) throw new UserError(`Архив распаковывается в ${formatBytes(total)}, предел ${formatBytes(this.deps.maxBytes)} (настройка limits.maxExtractGb)`, 413, 'archive_too_large');

    const parent = path.dirname(archive);
    const free = this.deps.freeSpace ? await this.deps.freeSpace(parent) : Number((await fs.promises.statfs(parent)).bavail) * Number((await fs.promises.statfs(parent)).bsize);
    if (free < total + this.deps.minFreeBytes) throw new UserError(`Недостаточно места на диске (нужно ${formatBytes(total)}, свободно ${formatBytes(free)})`, 507, 'insufficient_storage');

    const mode = input.mode === 'here' ? 'here' : 'folder';
    const flatten = mode === 'folder' ? singleTopFolder(entries) : null;
    const overwrite = !!input.overwrite;
    const jobId = this.deps.jobs.start(user.id, 'extract', archiveName, async control => {
      const staging = path.join(parent, `.sm-extract-${crypto.randomBytes(6).toString('hex')}`);
      await fs.promises.mkdir(staging);
      try {
        control.setPhase('extract');
        const resolve = (relative: string): string => {
          let rel = relative;
          if (flatten && (rel === flatten || rel.startsWith(flatten + '/'))) rel = rel.slice(flatten.length + 1);
          if (!rel) return staging; // запись самой «снятой» верхней папки указывает на корень распаковки: создавать нечего
          const target = path.join(staging, ...rel.split('/'));
          if (!isInside(staging, target)) throw new ZipError(`Запись «${relative}» выходит за пределы папки`);
          return target;
        };
        const onFile = async (files: number) => { control.setFiles(files); await this.deps.onProgress?.(files); };
        let outcome: { files: number; bytes: number; skipped: string[] };
        if (format === 'zip') {
          outcome = await extractEntries({ file: archive, entries: entries as ZipEntry[], budgetBytes: this.deps.maxBytes, signal: control.signal, onFile, resolve });
        } else if (externalTool) {
          // Программа распаковывает в пустую временную папку «как есть»; «снятие» верхней папки делается при переносе ниже
          await extractExternal(externalTool, archive, staging, control.signal);
          outcome = await sanitizeExtracted(staging, this.deps.maxBytes);
          control.setFiles(outcome.files);
          if (flatten) {
            const inner = path.join(staging, flatten);
            for (const name of await fs.promises.readdir(inner)) await fs.promises.rename(path.join(inner, name), path.join(staging, name));
            await fs.promises.rmdir(inner);
          }
        } else {
          outcome = await extractTar({ open: () => openTarStream(archive, format, control.signal), budgetBytes: this.deps.maxBytes, signal: control.signal, onFile, resolve });
        }
        control.signal.throwIfAborted();

        control.setPhase('place');
        let message: string;
        if (mode === 'folder') {
          const base = archiveName.replace(/\.(zip|tar\.(gz|xz|bz2|zst)|tgz|tbz2?|txz|tar|7z|rar)$/i, '') || 'архив';
          let name = base;
          for (let n = 2; fs.existsSync(path.join(parent, name)); n++) name = `${base} (${n})`; // имя уже занято — «сборка (2)»
          const destination = pathGuard.resolveInside(root, path.relative(root, path.join(parent, name)));
          await fs.promises.rename(staging, destination);
          message = `Распаковано в «${name}»: файлов ${outcome.files} (${formatBytes(outcome.bytes)})`;
        } else {
          let placed = 0;
          let existing = 0;
          const move = async (dir: string, rel: string): Promise<void> => {
            for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
              const from = path.join(dir, entry.name);
              const relative = rel ? `${rel}/${entry.name}` : entry.name;
              const target = pathGuard.resolveInside(root, path.relative(root, path.join(parent, ...relative.split('/')))); // проход через ссылки и служебные файлы закрыт
              if (entry.isDirectory()) { await fs.promises.mkdir(target, { recursive: true }); await move(from, relative); continue; }
              let current: fs.Stats | null = null;
              try { current = await fs.promises.lstat(target); } catch { /* нет */ }
              if (current && (!overwrite || current.isDirectory())) { existing++; continue; }
              await fs.promises.rename(from, target);
              placed++;
            }
          };
          await move(staging, '');
          message = `Распаковано файлов: ${placed} (${formatBytes(outcome.bytes)})` + (existing ? `; пропущено существующих: ${existing}` : '');
        }
        if (outcome.skipped.length) message += `; пропущено ссылок: ${outcome.skipped.length}`;
        return { message, result: { files: outcome.files, bytes: outcome.bytes, skipped: outcome.skipped } };
      } catch (error) {
        if (error instanceof ZipError) throw new UserError(`${error.message}. Ничего не распаковано.`, 400, 'bad_archive');
        throw error;
      } finally {
        await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    });
    this.deps.audit(user.username, 'file_extract', `${input.path} → ${mode === 'here' ? 'сюда' : 'в новую папку'}`, ip);
    return { job: jobId };
  }
}
