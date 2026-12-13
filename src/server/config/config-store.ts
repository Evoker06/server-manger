// Загрузка, проверка и безопасное сохранение config.json.
//
// Главные правила (каждое — ответ на реальную проблему старой версии):
//  1. Файл создаётся ПОЛНЫМ: пользователь видит все параметры и может их менять.
//     (В старой версии файл создавался только ради jwtSecret — поэтому agentOnly и остальное в нём не появлялось.)
//  2. Значения, которые написал пользователь, никогда не перезаписываются. При обновлении панели
//     добавляются только НОВЫЕ параметры, и перед любой записью делается копия config.json.bak-<время>.
//  3. Повреждённый файл не заменяется молча: панель останавливается с понятным сообщением.
//  4. Все ошибки собираются сразу и показываются списком, а не по одной за запуск.
//  5. Запись атомарная (временный файл + переименование): обрыв питания не оставит половину файла.
//  6. Секреты в интерфейсе и журналах показываются замаскированными.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SCHEMA, CONFIG_VERSION, secretPaths, type FieldSpec } from './schema.ts';
import { ConfigError } from '../common/errors.ts';

export type ConfigSection = Record<string, any>;
export type Config = { configVersion: number } & Record<string, any>;

export interface ValidationResult {
  config: Config;
  problems: string[];
  warnings: string[];
}

export interface LoadResult {
  config: Config;
  warnings: string[];
  /** Что произошло с файлом: ничего / создан / добавлены новые параметры / перенесён из старого формата. */
  fileAction: 'unchanged' | 'created' | 'filled' | 'migrated';
  /** Копии, созданные при этой загрузке (для сообщения пользователю). */
  backups: string[];
}

const SECRET_MASK_PREFIX = '••••';
const MAX_CONFIG_BACKUPS = 5;

/* ---------- значения по умолчанию ---------- */

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

export function defaultConfig(): Config {
  const config: Config = { configVersion: CONFIG_VERSION };
  for (const [section, spec] of Object.entries(SCHEMA)) {
    config[section] = {};
    for (const [field, fieldSpec] of Object.entries(spec.fields)) config[section][field] = clone(fieldSpec.default);
  }
  return config;
}

/* ---------- проверка ---------- */

function describeValue(value: unknown): string {
  if (value === null) return 'пустое значение (null)';
  if (Array.isArray(value)) return 'список';
  if (typeof value === 'object') return 'объект';
  if (typeof value === 'string') return `текст «${value.slice(0, 30)}»`;
  return String(value);
}

/** Проверяет одно значение. При ошибке возвращает значение по умолчанию и описание проблемы. */
function checkField(spec: FieldSpec, value: unknown, label: string): { value: unknown; problem?: string } {
  const fallback = clone(spec.default);
  switch (spec.kind) {
    case 'text':
      if (typeof value !== 'string') return { value: fallback, problem: `${label}: нужен текст, а указано ${describeValue(value)}` };
      return { value: value.trim() };

    case 'integer': {
      // Принимаем и число, и число в кавычках ("80") — это частая невинная ошибка при ручной правке.
      const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof number !== 'number' || !Number.isInteger(number)) {
        return { value: fallback, problem: `${label}: нужно целое число, а указано ${describeValue(value)}` };
      }
      if (number < (spec.min as number) || number > (spec.max as number)) {
        return { value: fallback, problem: `${label}: число должно быть от ${spec.min} до ${spec.max}, а указано ${number}` };
      }
      return { value: number };
    }

    case 'boolean':
      if (typeof value === 'boolean') return { value };
      if (value === 'true' || value === 'false') return { value: value === 'true' };
      return { value: fallback, problem: `${label}: нужно true или false (без кавычек), а указано ${describeValue(value)}` };

    case 'choice':
      if (typeof value === 'string' && (spec.choices as string[]).includes(value)) return { value };
      return { value: fallback, problem: `${label}: допустимо только ${(spec.choices as string[]).map(c => `«${c}»`).join(', ')}, а указано ${describeValue(value)}` };

    case 'list':
      if (Array.isArray(value) && value.every(item => typeof item === 'string')) return { value: value.map(item => item.trim()).filter(Boolean) };
      return { value: fallback, problem: `${label}: нужен список текстов, например ["https://a.example"], а указано ${describeValue(value)}` };
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Правила, которые зависят сразу от нескольких параметров. */
function checkRelations(config: Config, problems: string[], warnings: string[], platform: string): void {
  const { server, agent, security, notifications } = config;

  // Режим «только агент» без включённого агента = панель без интерфейса и без управления. Это тупик, поэтому ошибка.
  if (agent.onlyMode && !agent.enabled) {
    problems.push('agent.onlyMode: режим «только агент» требует agent.enabled = true, иначе до панели нельзя будет достучаться');
  }
  if (agent.enabled && (server.host === '127.0.0.1' || server.host === 'localhost')) {
    warnings.push('Агент включён, но server.host = 127.0.0.1: главная панель не сможет подключиться с другого компьютера. Для доступа по сети укажите "0.0.0.0" (и используйте HTTPS или VPN).');
  }
  if (server.publicUrl && !isHttpUrl(server.publicUrl)) {
    problems.push(`server.publicUrl: нужен адрес вида https://panel.example.com, а указано «${server.publicUrl}»`);
  }
  for (const origin of server.allowedOrigins as string[]) {
    if (!isHttpUrl(origin)) problems.push(`server.allowedOrigins: «${origin}» — не адрес сайта (пример: https://panel.example.com)`);
  }
  // root (uid 0) может занимать любые порты, поэтому ему предупреждение не показываем.
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (platform !== 'win32' && server.port < 1024 && !isRoot) {
    warnings.push(`server.port = ${server.port}: на Linux порты ниже 1024 требуют прав администратора. Проще порт 3000 и nginx/Caddy перед панелью.`);
  }
  if (security.cookieSecure === 'never' && server.host === '0.0.0.0') {
    warnings.push('security.cookieSecure = "never" на публично доступной панели: вход может перехватываться. Используйте HTTPS.');
  }

  // Адрес вебхука проверяем жёстко: иначе настройки можно было бы использовать, чтобы заставить сервер
  // отправлять запросы на произвольные внутренние адреса (SSRF).
  const webhook = notifications.discordWebhookUrl as string;
  if (webhook && !/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\/\d+\/[\w-]+$/.test(webhook)) {
    problems.push('notifications.discordWebhookUrl: это не похоже на адрес Discord Webhook (https://discord.com/api/webhooks/…)');
  }
  const telegramToken = notifications.telegramBotToken as string;
  if (telegramToken && !/^\d+:[\w-]{20,}$/.test(telegramToken)) {
    problems.push('notifications.telegramBotToken: токен должен выглядеть как 123456789:AA… — проверьте, что скопировали его целиком');
  }
  if (telegramToken && !notifications.telegramChatId) {
    problems.push('notifications.telegramChatId: укажите идентификатор чата, иначе Telegram-уведомления не работают');
  }
}

/** Проверяет настройки целиком. Ничего не пишет на диск и не бросает исключений. */
export function validateConfig(raw: unknown, platform: string = process.platform): ValidationResult {
  const problems: string[] = [];
  const warnings: string[] = [];
  const config = defaultConfig();

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config, problems: ['Файл настроек должен содержать JSON-объект: { ... }'], warnings };
  }
  const input = raw as Record<string, any>;

  if (input.configVersion !== undefined && input.configVersion !== CONFIG_VERSION) {
    if (typeof input.configVersion === 'number' && input.configVersion > CONFIG_VERSION) {
      problems.push(`configVersion = ${input.configVersion}: файл создан более новой версией панели (эта понимает ${CONFIG_VERSION}). Обновите панель.`);
    }
  }

  for (const [section, spec] of Object.entries(SCHEMA)) {
    const given = input[section];
    if (given === undefined) continue; // раздела нет — остаются значения по умолчанию
    if (given === null || typeof given !== 'object' || Array.isArray(given)) {
      problems.push(`${section}: должен быть блоком настроек { ... }`);
      continue;
    }
    for (const [field, fieldSpec] of Object.entries(spec.fields)) {
      if (given[field] === undefined) continue;
      const checked = checkField(fieldSpec, given[field], `${section}.${field}`);
      config[section][field] = checked.value;
      if (checked.problem) problems.push(checked.problem);
    }
    for (const key of Object.keys(given)) {
      if (!(key in spec.fields)) warnings.push(`Неизвестный параметр ${section}.${key} — возможно, опечатка. Он сохранён без изменений, но не используется.`);
    }
  }
  for (const key of Object.keys(input)) {
    if (key !== 'configVersion' && !(key in SCHEMA)) warnings.push(`Неизвестный раздел «${key}» — возможно, опечатка. Он сохранён без изменений, но не используется.`);
  }

  checkRelations(config, problems, warnings, platform);
  return { config, problems, warnings };
}

/* ---------- перенос из старого формата (версия 1.x: плоский config.json) ---------- */

const LEGACY_MARKERS = ['port', 'host', 'jwtSecret', 'fileRoot', 'backupRoot', 'logRoot', 'uploadRoot', 'agent', 'agentOnly', 'agentToken', 'trustProxy', 'limits', 'timeouts'];

/** Файл старого формата: нет configVersion, но есть характерные плоские ключи. Пустой {} — не старый формат. */
export function isLegacyConfig(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const input = raw as Record<string, unknown>;
  return input.configVersion === undefined && LEGACY_MARKERS.some(key => key in input);
}

/**
 * Переносит значения из старого плоского формата в новые разделы.
 * Возвращает новый «сырой» объект (ещё не проверенный) и список пояснений для пользователя.
 */
export function migrateLegacyConfig(old: Record<string, any>): { raw: Record<string, any>; notes: string[] } {
  const raw: Record<string, any> = { configVersion: CONFIG_VERSION };
  const notes: string[] = [];
  const put = (section: string, field: string, value: unknown) => {
    if (value === undefined) return;
    raw[section] = raw[section] || {};
    raw[section][field] = value;
  };

  put('server', 'host', old.host);
  put('server', 'port', old.port);
  put('server', 'trustProxy', old.trustProxy);
  put('storage', 'fileRoot', old.fileRoot);
  put('storage', 'backupRoot', old.backupRoot);
  put('storage', 'logRoot', old.logRoot);
  put('storage', 'uploadRoot', old.uploadRoot);
  put('security', 'allowExternalLinks', old.allowExternalLinks);

  // В старой версии agent мог быть и true, и просто наличие agentToken включало режим агента.
  const agentEnabled = old.agent === true || (typeof old.agentToken === 'string' && old.agentToken.length > 0);
  if (agentEnabled) put('agent', 'enabled', true);
  put('agent', 'onlyMode', old.agentOnly);
  put('agent', 'token', old.agentToken);
  put('agent', 'id', old.agentId);
  put('agent', 'name', old.agentName);
  put('agent', 'announce', old.announce);
  put('servers', 'discovery', old.discovery);

  for (const key of ['maxFileGb', 'uploadChunkMb', 'minFreeDiskMb', 'uploadSessionHours', 'maxActiveUploads', 'maxZipItems']) {
    put('limits', key, old.limits?.[key]);
  }
  for (const key of ['requestMinutes', 'idleMinutes', 'headersSeconds', 'keepAliveSeconds', 'uploadStallSeconds', 'proxyIdleMinutes']) {
    put('timeouts', key, old.timeouts?.[key]);
  }
  if (old.maxExtractGb !== undefined) put('limits', 'maxExtractGb', old.maxExtractGb);
  else if (typeof old.maxExtractMb === 'number') put('limits', 'maxExtractGb', Math.max(1, Math.ceil(old.maxExtractMb / 1024)));
  put('limits', 'maxExtractFiles', old.maxExtractFiles);

  if (old.jwtSecret !== undefined) {
    notes.push('jwtSecret больше не используется: в версии 2.0 вход работает на сессиях, которые хранятся в базе и могут быть отозваны. Все пользователи войдут заново.');
  }
  return { raw, notes };
}

/* ---------- запись на диск ---------- */

function timestamp(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** Копия файла рядом с ним. Старые копии удаляются, остаются последние MAX_CONFIG_BACKUPS. */
export function backupConfigFile(file: string, suffix = 'bak'): string {
  const copy = `${file}.${suffix}-${timestamp()}`;
  fs.copyFileSync(file, copy);
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.${suffix}-`;
  const old = fs.readdirSync(dir).filter(name => name.startsWith(prefix)).sort();
  for (const name of old.slice(0, Math.max(0, old.length - MAX_CONFIG_BACKUPS))) fs.rmSync(path.join(dir, name), { force: true });
  return copy;
}

/** Атомарная запись: сначала во временный файл, потом переименование. Права 0600 — файл содержит секреты. */
export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(temporary, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(data, null, 2) + '\n');
    fs.fsyncSync(fd); // данные должны дойти до диска ДО переименования
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, file);
}

/** Читает JSON из файла. Файл не найден → undefined. Файл повреждён → понятная ошибка, файл НЕ трогаем. */
function readJsonFile(file: string): unknown {
  if (!fs.existsSync(file)) return undefined;
  let content = fs.readFileSync(file, 'utf8');
  if (content.charCodeAt(0) === 0xfeff) content = content.slice(1); // «Блокнот» Windows добавляет BOM
  try {
    return JSON.parse(content);
  } catch (error) {
    throw new ConfigError([
      `Файл не является корректным JSON (${(error as Error).message}).`,
      'Файл НЕ изменён. Исправьте его вручную (частые причины: лишняя запятая, пропущенная кавычка) или переименуйте — тогда будет создан новый файл с настройками по умолчанию.',
    ], file);
  }
}

/** Добавляет в сырой объект только отсутствующие параметры. Значения пользователя не затрагиваются. */
function fillMissing(raw: Record<string, any>, complete: Config): { result: Record<string, any>; added: number } {
  const result = clone(raw);
  let added = 0;
  if (result.configVersion === undefined) { result.configVersion = complete.configVersion; added++; }
  for (const [section, spec] of Object.entries(SCHEMA)) {
    if (result[section] === undefined || result[section] === null || typeof result[section] !== 'object') { result[section] = {}; }
    for (const field of Object.keys(spec.fields)) {
      if (result[section][field] === undefined) { result[section][field] = complete[section][field]; added++; }
    }
  }
  return { result, added };
}

/** Создаёт постоянные идентификатор и ключ агента, если режим агента включён, а их ещё нет. */
function ensureAgentSecrets(config: Config): boolean {
  if (!config.agent.enabled) return false;
  let changed = false;
  if (!config.agent.id) { config.agent.id = crypto.randomBytes(8).toString('hex'); changed = true; }
  if (!config.agent.token) { config.agent.token = crypto.randomBytes(32).toString('hex'); changed = true; }
  return changed;
}

/* ---------- главная функция запуска ---------- */

/**
 * Читает config.json, при необходимости создаёт или дополняет его, проверяет и возвращает готовые настройки.
 * Бросает ConfigError, если файл повреждён или значения неверны — запуск панели в этом случае должен остановиться.
 */
export function loadConfig(file: string, options: { platform?: string } = {}): LoadResult {
  const rawFromDisk = readJsonFile(file);
  const backups: string[] = [];
  const warnings: string[] = [];
  let fileAction: LoadResult['fileAction'] = 'unchanged';
  let raw: Record<string, any> = {};

  if (rawFromDisk === undefined) {
    fileAction = 'created';
  } else if (isLegacyConfig(rawFromDisk)) {
    const migrated = migrateLegacyConfig(rawFromDisk as Record<string, any>);
    raw = migrated.raw;
    warnings.push(...migrated.notes);
    backups.push(backupConfigFile(file, 'legacy-v1')); // исходный файл сохраняется целиком, ничего не теряется
    fileAction = 'migrated';
  } else if (rawFromDisk !== null && typeof rawFromDisk === 'object' && !Array.isArray(rawFromDisk)) {
    raw = rawFromDisk as Record<string, any>;
  } else {
    throw new ConfigError(['Файл настроек должен содержать JSON-объект: { ... }. Файл не изменён.'], file);
  }

  const validation = validateConfig(raw, options.platform);
  if (validation.problems.length) throw new ConfigError(validation.problems, file);
  warnings.push(...validation.warnings);
  const config = validation.config;

  const secretsGenerated = ensureAgentSecrets(config);
  const { result, added } = fillMissing(raw, config);

  // Секреты агента записываем в файл как есть; пользовательские значения остаются нетронутыми.
  if (secretsGenerated) {
    result.agent = result.agent || {};
    result.agent.id = config.agent.id;
    result.agent.token = config.agent.token;
  }

  const needsWrite = fileAction === 'created' || fileAction === 'migrated' || added > 0 || secretsGenerated;
  if (needsWrite) {
    if (fileAction === 'unchanged') {
      fileAction = 'filled';
      backups.push(backupConfigFile(file));
    }
    writeJsonAtomic(file, result);
  }
  return { config, warnings, fileAction, backups };
}

/* ---------- безопасное изменение из интерфейса ---------- */

/** Показывает секрет в виде ••••abcd. Пустой секрет остаётся пустым — по этому видно, что он не задан. */
export function maskSecret(value: unknown): string {
  const text = typeof value === 'string' ? value : '';
  if (!text) return '';
  return SECRET_MASK_PREFIX + (text.length > 8 ? text.slice(-4) : '');
}

/** Копия настроек, пригодная для показа в интерфейсе и журнале: секреты замаскированы. */
export function maskSecrets(config: Config): Config {
  const copy = clone(config);
  for (const secretPath of secretPaths()) {
    const [section, field] = secretPath.split('.');
    copy[section][field] = maskSecret(copy[section][field]);
  }
  return copy;
}

export interface SaveResult {
  config: Config;
  /** Параметры, изменения которых заработают только после перезапуска панели. */
  restartRequired: string[];
  backup: string | null;
}

/**
 * Применяет изменения из интерфейса: { server: { port: 3000 }, security: { sessionHours: 24 } }.
 * Сначала проверяется ВСЁ; если есть ошибка, файл остаётся как был.
 * Значение секрета, равное маске (••••abcd) или не указанное, означает «не менять».
 */
export function saveConfigPatch(file: string, patch: Record<string, Record<string, unknown>>): SaveResult {
  const current = readJsonFile(file);
  if (current === undefined || current === null || typeof current !== 'object' || Array.isArray(current)) {
    throw new ConfigError(['Файл настроек не найден или повреждён — изменения не применены.'], file);
  }
  const merged = clone(current) as Record<string, any>;
  const problems: string[] = [];
  const restartRequired: string[] = [];
  const secrets = new Set(secretPaths());

  for (const [section, values] of Object.entries(patch)) {
    const spec = SCHEMA[section];
    if (!spec) { problems.push(`Неизвестный раздел «${section}»`); continue; }
    if (values === null || typeof values !== 'object') { problems.push(`${section}: должен быть блоком настроек`); continue; }
    merged[section] = merged[section] || {};
    for (const [field, value] of Object.entries(values)) {
      const label = `${section}.${field}`;
      if (!(field in spec.fields)) { problems.push(`Неизвестный параметр ${label}`); continue; }
      if (secrets.has(label) && (value === undefined || (typeof value === 'string' && value.startsWith(SECRET_MASK_PREFIX)))) continue;
      if (JSON.stringify(merged[section][field]) !== JSON.stringify(value) && spec.fields[field].restart) restartRequired.push(label);
      merged[section][field] = value;
    }
  }
  const validation = validateConfig(merged);
  problems.push(...validation.problems);
  if (problems.length) throw new ConfigError(problems, file);

  const backup = backupConfigFile(file);
  writeJsonAtomic(file, merged);
  return { config: validation.config, restartRequired, backup };
}

/* ---------- папки ---------- */

export interface PanelPaths {
  root: string;
  dataDir: string;
  fileRoot: string;
  backupRoot: string;
  logRoot: string;
  uploadRoot: string;
  panelLogDir: string;
  panelBackupDir: string;
}

/** Превращает пути из настроек в абсолютные и создаёт папки. Windows-путь (E:\...) на Linux заменяется папкой по умолчанию. */
export function preparePaths(config: Config, rootDir: string): PanelPaths {
  const problems: string[] = [];
  const resolveFolder = (value: string, fallback: string, label: string): string => {
    let chosen = value;
    if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(chosen)) chosen = fallback; // путь Windows в Linux не работает
    const absolute = path.resolve(rootDir, chosen);
    try {
      fs.mkdirSync(absolute, { recursive: true });
    } catch (error) {
      problems.push(`${label}: не удалось создать папку «${absolute}» (${(error as Error).message})`);
    }
    return absolute;
  };

  const paths: PanelPaths = {
    root: rootDir,
    dataDir: resolveFolder(config.storage.dataDir, './data', 'storage.dataDir'),
    fileRoot: resolveFolder(config.storage.fileRoot, './servers', 'storage.fileRoot'),
    backupRoot: resolveFolder(config.storage.backupRoot, './storage/backups', 'storage.backupRoot'),
    logRoot: resolveFolder(config.storage.logRoot, './storage/logs', 'storage.logRoot'),
    uploadRoot: resolveFolder(config.storage.uploadRoot, './storage/uploads', 'storage.uploadRoot'),
    panelLogDir: resolveFolder(config.logging.directory, './storage/panel-logs', 'logging.directory'),
    panelBackupDir: resolveFolder(config.backups.directory, './storage/panel-backups', 'backups.directory'),
  };
  if (problems.length) throw new ConfigError(problems);
  return paths;
}
