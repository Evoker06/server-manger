// Проверка и нормализация настроек приложения из запроса.
// Строго: неизвестные поля отклоняются (опечатка не должна «молча» пропасть), все значения проверяются по типу и границам.

import fs from 'node:fs';
import path from 'node:path';
import { UserError } from '../common/errors.ts';
import { buildLaunch, normalizeLaunch, parseLaunch, type BuildResult } from '../launch/presets.ts';
import { APP_TYPES, parseDependencies, parseEnv, type AppRecord } from './app-types.ts';

export type AppFields = Omit<AppRecord, 'id' | 'working_dir_state'>;

const ALLOWED_FIELDS = new Set([
  'name', 'type', 'command', 'working_dir', 'runtime', 'runtime_path', 'stop_command', 'env', 'port',
  'auto_start', 'auto_restart', 'restart_delay', 'max_restarts', 'ready_delay', 'depends_on', 'launch',
]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ENV_VARIABLES = 200;

const fail = (message: string): never => { throw new UserError(message, 400, 'invalid_request'); };

function text(body: Record<string, unknown>, key: string, label: string, max: number, fallback: string, required = false): string {
  const value = body[key];
  if (value === undefined) {
    if (required && !fallback) return fail(`Поле «${label}» обязательно`);
    return fallback;
  }
  if (typeof value !== 'string') return fail(`Поле «${label}» должно быть текстом`);
  const trimmed = value.trim();
  if (trimmed.includes('\0')) return fail(`Поле «${label}» содержит недопустимый символ`);
  if (trimmed.length > max) return fail(`Поле «${label}» слишком длинное (максимум ${max} символов)`);
  if (required && !trimmed) return fail(`Поле «${label}» обязательно`);
  return trimmed;
}

function integer(body: Record<string, unknown>, key: string, label: string, min: number, max: number, fallback: number): number {
  const value = body[key];
  if (value === undefined) return fallback;
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max) return fail(`Поле «${label}»: нужно целое число от ${min} до ${max}`);
  return number;
}

function flag(body: Record<string, unknown>, key: string, label: string, fallback: number): number {
  const value = body[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') return fail(`Поле «${label}» должно быть true или false`);
  return value ? 1 : 0;
}

/** Папка существует и это папка. Для диска Windows, который сейчас недоступен, сообщение отдельное. */
function checkWorkingDir(dir: string, platform: string): void {
  if (platform === 'win32' && /^[A-Za-z]:/.test(dir) && !fs.existsSync(dir.slice(0, 2) + '\\')) fail(`Диск ${dir.slice(0, 2)} сейчас недоступен. Подключите его или выберите другую папку.`);
  let isDirectory = false;
  try { isDirectory = fs.statSync(dir).isDirectory(); } catch { return fail('Рабочая папка не найдена: ' + dir); }
  if (!isDirectory) fail('Указанный путь — файл, а не папка: ' + dir);
}

/**
 * existing = null — создание (обязательны название, команда и папка); иначе — изменение: не указанные поля сохраняют прежние значения.
 * Поле launch ({ preset, params }) — настройка из конструктора запуска: команда, команда остановки и тип собираются из неё на сервере
 * (браузеру не доверяем), а сама настройка сохраняется, чтобы форму можно было открыть и поправить. launch: null — вернуться к ручной команде.
 * Рабочая папка проверяется только если её меняют: у приложения с исчезнувшей папкой можно править остальные настройки.
 */
export function parseAppInput(raw: unknown, existing: AppRecord | null, options: { platform?: string } = {}): AppFields {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return fail('Запрос: ожидается объект { … }');
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) if (!ALLOWED_FIELDS.has(key)) fail(`Неизвестное поле «${key}»`);

  const platform = options.platform ?? process.platform;
  const old = existing;

  let port: number | null = old?.port ?? null;
  if (body.port !== undefined) port = body.port === null || body.port === '' ? null : integer(body, 'port', 'Порт', 1, 65535, 0);

  let launchJson = old?.launch_json ?? '';
  let derived: BuildResult | null = null;
  if (body.launch !== undefined) {
    if (body.launch === null) launchJson = '';
    else {
      const config = normalizeLaunch(body.launch);
      if (body.command !== undefined) fail('Передайте что-то одно: «launch» (конструктор) или «command» (готовая команда)');
      derived = buildLaunch(config, { platform, port });
      if (derived.problems.length) fail(derived.problems[0]);
      launchJson = JSON.stringify(config);
    }
  }

  // Поменяли только порт у приложения, настроенного конструктором: команда содержит старый порт, поэтому пересобираем её из сохранённой настройки
  let rebuilt: BuildResult | null = null;
  if (!derived && body.launch === undefined && body.command === undefined && old?.launch_json && port !== old.port) {
    const stored = parseLaunch(old.launch_json);
    const candidate = stored ? buildLaunch(stored, { platform, port }) : null;
    if (candidate && !candidate.problems.length) rebuilt = candidate;
  }

  const name = text(body, 'name', 'Название', 100, old?.name ?? '', true);
  const command = derived ? derived.command : rebuilt ? rebuilt.command : text(body, 'command', 'Команда запуска', 4000, old?.command ?? '', true);
  // Команду поменяли вручную — сохранённая настройка конструктора устарела, иначе форма показывала бы не то, что запускается
  if (!derived && !rebuilt && body.launch === undefined && old && command !== old.command) launchJson = '';
  const workingDir = text(body, 'working_dir', 'Рабочая папка', 1024, old?.working_dir ?? '', true);
  if (!path.isAbsolute(workingDir) && !/^[A-Za-z]:[\\/]/.test(workingDir)) fail('Рабочая папка: укажите полный путь (например, /srv/mc или E:\\servers\\mc)');
  if (!old || old.working_dir !== workingDir) checkWorkingDir(workingDir, platform);

  const type = derived && body.type === undefined ? derived.type : text(body, 'type', 'Тип', 32, old?.type ?? 'auto');
  if (!(APP_TYPES as readonly string[]).includes(type)) fail(`Тип: допустимо ${APP_TYPES.join(', ')}`);

  let envJson = old?.env_json ?? '{}';
  if (body.env !== undefined) {
    const env = body.env;
    if (env === null || typeof env !== 'object' || Array.isArray(env)) return fail('Переменные окружения: ожидается объект { ИМЯ: "значение" }');
    const entries = Object.entries(env as Record<string, unknown>);
    if (entries.length > MAX_ENV_VARIABLES) fail(`Переменных окружения не больше ${MAX_ENV_VARIABLES}`);
    const clean: Record<string, string> = {};
    for (const [key, value] of entries) {
      if (!ENV_NAME.test(key)) fail(`Недопустимое имя переменной: ${key}`);
      const asText = String(value ?? '');
      if (asText.length > 8192) fail(`Значение переменной ${key} слишком длинное`);
      clean[key] = asText;
    }
    envJson = JSON.stringify(clean);
  }

  let dependsOn = old?.depends_on ?? '[]';
  if (body.depends_on !== undefined) {
    const list = body.depends_on;
    if (!Array.isArray(list) || list.length > 20 || !list.every(item => Number.isInteger(item) && (item as number) > 0)) return fail('Зависимости: список номеров приложений (не больше 20)');
    dependsOn = JSON.stringify(list);
  }

  return {
    name, type, command, working_dir: workingDir,
    runtime: text(body, 'runtime', 'Среда выполнения', 64, old?.runtime ?? ''),
    runtime_path: text(body, 'runtime_path', 'Путь к среде выполнения', 1024, old?.runtime_path ?? ''),
    stop_command: derived && body.stop_command === undefined ? derived.stopCommand : text(body, 'stop_command', 'Команда остановки', 1000, old?.stop_command ?? ''),
    env_json: envJson,
    launch_json: launchJson,
    depends_on: dependsOn,
    ready_delay: integer(body, 'ready_delay', 'Пауза после запуска', 0, 3600, old?.ready_delay ?? 0),
    auto_start: flag(body, 'auto_start', 'Автозапуск', old?.auto_start ?? 0),
    auto_restart: flag(body, 'auto_restart', 'Автоперезапуск', old?.auto_restart ?? 0),
    restart_delay: integer(body, 'restart_delay', 'Пауза перед перезапуском', 0, 86400, old?.restart_delay ?? 5),
    max_restarts: integer(body, 'max_restarts', 'Максимум перезапусков', 0, 1000, old?.max_restarts ?? 5),
    port,
  };
}

/** Что видит интерфейс. Значения переменных окружения (в них бывают пароли и токены) отдаются только тем, кто может их менять. */
export function describeApp(app: AppRecord, status: { running: boolean; pid: number | null; uptimeMs: number; restarts: number }, includeEnv: boolean) {
  const env = parseEnv(app.env_json);
  return {
    id: app.id, name: app.name, type: app.type, command: app.command, working_dir: app.working_dir,
    runtime: app.runtime, runtime_path: app.runtime_path, stop_command: app.stop_command,
    launch: parseLaunch(app.launch_json),
    envKeys: Object.keys(env), ...(includeEnv ? { env } : {}),
    port: app.port, auto_start: !!app.auto_start, auto_restart: !!app.auto_restart,
    restart_delay: app.restart_delay, max_restarts: app.max_restarts, ready_delay: app.ready_delay,
    working_dir_state: app.working_dir_state,
    depends_on: parseDependencies(app.depends_on),
    ...status,
  };
}
