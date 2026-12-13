// Определение формата архива по первым байтам (расширение файла может быть любым) и открытие потока TAR с распаковкой сжатия.
// gzip распаковывает сам Node; xz, bzip2 и zstd — программы системы (если их нет, пользователь получает понятное сообщение).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { PassThrough, Readable } from 'node:stream';
import zlib from 'node:zlib';
import { UserError } from '../common/errors.ts';
import { ZipError } from './zip-reader.ts';

export type ArchiveFormat = 'zip' | 'tar' | 'tar.gz' | 'tar.xz' | 'tar.bz2' | 'tar.zst' | '7z' | 'rar' | 'unknown';

export function detectFormat(head: Buffer): ArchiveFormat {
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05)) return 'zip';
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) return 'tar.gz';
  if (head.length >= 6 && head.subarray(0, 6).equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]))) return 'tar.xz';
  if (head.length >= 3 && head.subarray(0, 3).toString('latin1') === 'BZh') return 'tar.bz2';
  if (head.length >= 4 && head.readUInt32LE(0) === 0xfd2fb528) return 'tar.zst';
  if (head.length >= 6 && head.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))) return '7z';
  if (head.length >= 7 && head.subarray(0, 4).toString('latin1') === 'Rar!') return 'rar';
  if (head.length >= 512 && head.subarray(257, 262).toString('latin1') === 'ustar') return 'tar';
  return 'unknown';
}

/** Старый TAR без метки «ustar»: узнаём по верной контрольной сумме первого заголовка. */
export function looksLikeTar(head: Buffer): boolean {
  if (head.length < 512) return false;
  let sum = 0;
  for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 0x20 : head[index];
  const stored = parseInt(head.subarray(148, 156).toString('latin1').replace(/\0.*$/s, '').trim() || 'x', 8);
  return sum === stored;
}

export async function readHead(file: string, bytes = 512): Promise<Buffer> {
  const handle = await fs.promises.open(file, 'r');
  try { const buffer = Buffer.alloc(bytes); const { bytesRead } = await handle.read(buffer, 0, bytes, 0); return buffer.subarray(0, bytesRead); } finally { await handle.close(); }
}

const TOOL: Record<string, { command: string; title: string }> = {
  'tar.xz': { command: 'xz', title: '.xz' },
  'tar.bz2': { command: 'bzip2', title: '.bz2' },
  'tar.zst': { command: 'zstd', title: '.zst' },
};

/** Открывает поток несжатого TAR. Поток нужно закрыть (destroy) после чтения; ошибки сжатия приходят как ошибки потока. */
export function openTarStream(file: string, format: ArchiveFormat, signal?: AbortSignal): Readable {
  const source = fs.createReadStream(file);
  if (format === 'tar') return source;
  const output = new PassThrough();
  if (format === 'tar.gz') {
    const gunzip = zlib.createGunzip();
    source.on('error', error => output.destroy(error));
    gunzip.on('error', error => output.destroy(new ZipError(`Повреждённый архив gzip: ${error.message}`)));
    output.on('close', () => { source.destroy(); gunzip.destroy(); });
    source.pipe(gunzip).pipe(output);
    return output;
  }
  const tool = TOOL[format];
  if (!tool) throw new ZipError('Неизвестный формат сжатия');
  source.destroy(); // читать файл будет сама программа
  const child = spawn(tool.command, ['-dc', '--', file], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-500); });
  child.once('error', (error: NodeJS.ErrnoException) => output.destroy(error.code === 'ENOENT'
    ? new UserError(`Для архивов ${tool.title} на этом компьютере не установлена программа «${tool.command}». Установите её или распакуйте архив вручную.`, 501, 'tool_missing')
    : error));
  child.once('close', code => { if (code !== 0 && !output.destroyed) output.destroy(new ZipError(`Не удалось снять сжатие ${tool.title}: ${stderr.trim().split('\n')[0] || 'код ' + code}`)); });
  output.on('close', () => child.kill());
  signal?.addEventListener('abort', () => child.kill(), { once: true });
  child.stdout.pipe(output);
  return output;
}
