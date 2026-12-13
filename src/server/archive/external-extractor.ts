// Распаковка 7z и RAR внешней программой (7-Zip или unrar). Встроенного разбора этих форматов нет: они сложны, и ошибка в нём
// опаснее, чем вызов проверенной программы. Поэтому вокруг программы стоят свои проверки — до и после:
//
//  ДО:    архив перечисляется (без распаковки); любое абсолютное имя, «..», ссылка или превышение лимитов — отказ всему архиву;
//  ПОСЛЕ: готовая папка обходится целиком: ссылки и особые файлы удаляются, всё должно лежать строго внутри папки, объём сверяется с бюджетом.
//
// Честная оговорка: от ошибок в самой программе (например, в старых версиях p7zip) эти проверки полностью не защищают.
// Используйте актуальный 7-Zip; отключить распаковку 7z/rar совсем можно настройкой limits.externalExtractors = false.
// Эта часть проверена на подменённой программе (разбор вывода, порядок вызовов, проверки результата), но не на настоящих 7-Zip/unrar.

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from '../common/errors.ts';
import { sanitizeEntryName, ZipError } from './zip-reader.ts';

export interface ExternalEntry { name: string; size: number; isDirectory: boolean; isLink: boolean }

const run = (command: string, args: string[], options: { timeoutMs: number; cwd?: string }): Promise<string> => new Promise((resolve, reject) => {
  execFile(command, args, { timeout: options.timeoutMs, cwd: options.cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
    if (error) { const wrapped = error as NodeJS.ErrnoException & { stderr?: string }; wrapped.stderr = stderr; reject(wrapped); } else resolve(stdout);
  });
});

/** Ищет установленную программу: 7-Zip (разные названия и типичные папки Windows) для 7z и RAR, unrar — только для RAR. */
export async function findExtractor(format: '7z' | 'rar', options: { env?: NodeJS.ProcessEnv; platform?: string; probe?: (command: string) => Promise<boolean> } = {}): Promise<{ command: string; kind: '7z' | 'unrar' } | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const probe = options.probe ?? (async (command: string) => { try { await run(command, [], { timeoutMs: 5000 }); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; } });
  const sevenZip = ['7zz', '7z', '7za', '7zr'];
  if (platform === 'win32') for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432]) if (base) sevenZip.unshift(path.join(base, '7-Zip', '7z.exe'));
  for (const command of sevenZip) if (await probe(command)) return { command, kind: '7z' };
  if (format === 'rar') for (const command of ['unrar', 'unrar-free']) if (await probe(command)) return { command, kind: 'unrar' };
  return null;
}

/** Разбор вывода «7z l -slt -ba»: блоки «Ключ = значение», разделённые пустой строкой. */
export function parse7zListing(text: string): ExternalEntry[] {
  const entries: ExternalEntry[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const fields: Record<string, string> = {};
    for (const line of block.split(/\r?\n/)) {
      const index = line.indexOf(' = ');
      if (index > 0) fields[line.slice(0, index).trim()] = line.slice(index + 3);
    }
    if (fields.Path === undefined) continue;
    const attributes = fields.Attributes ?? '';
    const isDirectory = fields.Folder === '+' || /^D/.test(attributes) || /^d/.test(attributes);
    const isLink = /^l/.test(attributes) || fields['Symbolic Link'] !== undefined || fields['Hard Link'] !== undefined || fields.Link !== undefined;
    entries.push({ name: fields.Path, size: Number(fields.Size) || 0, isDirectory, isLink });
  }
  return entries;
}

/** Разбор вывода «unrar vt» (технический список): блоки «Name: …», «Type: File|Directory|…», «Size: …». */
export function parseUnrarListing(text: string): ExternalEntry[] {
  const entries: ExternalEntry[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const get = (key: string) => new RegExp(`^\\s*${key}:\\s*(.*)$`, 'm').exec(block)?.[1]?.trim();
    const name = get('Name');
    if (!name) continue;
    const type = get('Type') ?? 'File';
    entries.push({ name, size: Number(get('Size')) || 0, isDirectory: /^Directory/i.test(type), isLink: /link/i.test(type) });
  }
  return entries;
}

export async function listExternal(tool: { command: string; kind: '7z' | 'unrar' }, file: string): Promise<ExternalEntry[]> {
  try {
    const output = tool.kind === '7z'
      ? await run(tool.command, ['l', '-slt', '-ba', '-sccUTF-8', '--', file], { timeoutMs: 120_000 })
      : await run(tool.command, ['vt', '-idq', '--', file], { timeoutMs: 120_000 });
    return tool.kind === '7z' ? parse7zListing(output) : parseUnrarListing(output);
  } catch (error) {
    const detail = ((error as { stderr?: string }).stderr || (error as Error).message || '').trim().split('\n')[0].slice(0, 200);
    if (/password|encrypted|Wrong password/i.test(detail)) throw new UserError('Архив защищён паролем — такие архивы не поддерживаются', 400, 'encrypted_archive');
    throw new ZipError(`Не удалось прочитать архив программой ${path.basename(tool.command)}: ${detail || 'неизвестная ошибка'}`);
  }
}

/** Проверка списка ДО распаковки. Возвращает безопасные записи (с очищенными именами). */
export function checkListing(entries: ExternalEntry[], limits: { maxEntries: number; maxBytes: number }): Array<{ name: string; size: number; isDirectory: boolean }> {
  if (entries.length > limits.maxEntries) throw new ZipError(`В архиве больше ${limits.maxEntries} файлов`);
  let total = 0;
  const safe: Array<{ name: string; size: number; isDirectory: boolean }> = [];
  for (const entry of entries) {
    if (entry.isLink) throw new ZipError(`В архиве есть ссылка «${entry.name}». Архивы 7z и RAR со ссылками не распаковываются — для них используйте ZIP или TAR`);
    safe.push({ name: sanitizeEntryName(entry.name), size: entry.size, isDirectory: entry.isDirectory });
    total += entry.size;
    if (total > limits.maxBytes) throw new ZipError('Распаковка превышает допустимый объём (защита от «архивной бомбы»)');
  }
  return safe;
}

export async function extractExternal(tool: { command: string; kind: '7z' | 'unrar' }, file: string, staging: string, signal?: AbortSignal): Promise<void> {
  const args = tool.kind === '7z'
    ? ['x', '-y', '-bd', '-aoa', '-sccUTF-8', `-o${staging}`, '--', file]
    : ['x', '-y', '-o+', '-idq', '--', file, staging + path.sep];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(tool.command, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, cwd: staging });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-800); });
    const onAbort = () => child.kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', reject);
    child.once('close', code => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(signal.reason ?? new Error('Отменено'));
      if (code === 0) return resolve();
      reject(new ZipError(`Программа ${path.basename(tool.command)} завершилась с ошибкой: ${stderr.trim().split('\n').pop()?.slice(0, 200) || 'код ' + code}`));
    });
  });
}

/** Проверка и очистка результата ПОСЛЕ распаковки: ссылки и особые файлы удаляются, объём и вложенность проверяются. */
export async function sanitizeExtracted(root: string, budgetBytes: number): Promise<{ files: number; bytes: number; skipped: string[] }> {
  const realRoot = await fs.promises.realpath(root);
  const skipped: string[] = [];
  let files = 0, bytes = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stat = await fs.promises.lstat(full);
      if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
        await fs.promises.rm(full, { force: true, recursive: true });
        skipped.push(`${path.relative(root, full).split(path.sep).join('/')} (ссылка или особый файл)`);
        continue;
      }
      const real = await fs.promises.realpath(full);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new ZipError(`Распаковка вышла за пределы папки: ${entry.name}`);
      if (stat.isDirectory()) { await walk(full); continue; }
      files++; bytes += stat.size;
      if (bytes > budgetBytes) throw new ZipError('Распаковка превышает допустимый объём (защита от «архивной бомбы»)');
    }
  };
  await walk(root);
  return { files, bytes, skipped };
}
