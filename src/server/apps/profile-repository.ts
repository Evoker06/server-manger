// Профили запуска: несколько вариантов команды для одного приложения (например, «Java 17», «Java 21», «Отладка»).
// Профиль можно применить к приложению (пока оно остановлено): команда, среда и переменные копируются в настройки приложения.
// Как и у самого приложения, профиль настраивается конструктором запуска (поле launch = { preset, params }): команду, команду остановки
// и тип собирает сервер, а сама настройка хранится, чтобы профиль можно было открыть и поправить теми же полями, что и приложение.

import type { Db } from '../db/database.ts';
import { UserError } from '../common/errors.ts';
import { asObject } from '../http/validate.ts';
import { buildLaunch, normalizeLaunch, type BuildResult } from '../launch/presets.ts';

export interface ProfileRecord { id: number; app_id: number; name: string; command: string; runtime_path: string; env_json: string; note: string; launch_json: string; stop_command: string }

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const fail = (message: string): never => { throw new UserError(message, 400, 'invalid_request'); };

export interface ProfileFields { name: string; command: string; runtime_path: string; env_json: string; note: string; launch_json: string; stop_command: string }

/** platform и port нужны, чтобы собрать команду из настройки конструктора так же, как это делается для приложения. */
export function parseProfileInput(raw: unknown, old: ProfileRecord | null, options: { platform?: string; port?: number | null } = {}): ProfileFields {
  const body = asObject(raw);
  for (const key of Object.keys(body)) if (!['name', 'command', 'runtime_path', 'env', 'note', 'launch', 'stop_command'].includes(key)) fail(`Неизвестное поле «${key}»`);
  const text = (key: string, label: string, max: number, fallback: string, required = false): string => {
    const value = body[key];
    if (value === undefined) { if (required && !fallback) fail(`Поле «${label}» обязательно`); return fallback; }
    if (typeof value !== 'string' || value.includes('\0') || value.length > max) return fail(`Поле «${label}» должно быть текстом не длиннее ${max} символов`);
    const trimmed = value.trim();
    if (required && !trimmed) fail(`Поле «${label}» обязательно`);
    return trimmed;
  };
  let launchJson = old?.launch_json ?? '';
  let derived: BuildResult | null = null;
  if (body.launch !== undefined) {
    if (body.launch === null) launchJson = '';
    else {
      if (body.command !== undefined) fail('Передайте что-то одно: «launch» (конструктор) или «command» (готовая команда)');
      const config = normalizeLaunch(body.launch);
      derived = buildLaunch(config, { platform: options.platform ?? process.platform, port: options.port ?? null });
      if (derived.problems.length) fail(derived.problems[0]);
      launchJson = JSON.stringify(config);
    }
  }

  let envJson = old?.env_json ?? '{}';
  if (body.env !== undefined) {
    const env = body.env;
    if (env === null || typeof env !== 'object' || Array.isArray(env)) return fail('Переменные окружения: ожидается объект { ИМЯ: "значение" }');
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
      if (!ENV_NAME.test(key)) fail(`Недопустимое имя переменной: ${key}`);
      clean[key] = String(value ?? '').slice(0, 8192);
    }
    if (Object.keys(clean).length > 200) fail('Переменных окружения не больше 200');
    envJson = JSON.stringify(clean);
  }
  const command = derived ? derived.command : text('command', 'Команда запуска', 4000, old?.command ?? '', true);
  // Команду поменяли вручную — сохранённая настройка конструктора устарела: иначе форма показывала бы не то, что запускается
  if (!derived && body.launch === undefined && old && command !== old.command) launchJson = '';
  return {
    name: text('name', 'Название', 100, old?.name ?? '', true),
    command,
    runtime_path: text('runtime_path', 'Путь к среде выполнения', 1024, old?.runtime_path ?? ''),
    env_json: envJson,
    note: text('note', 'Заметка', 500, old?.note ?? ''),
    launch_json: launchJson,
    stop_command: derived && body.stop_command === undefined ? derived.stopCommand : text('stop_command', 'Команда остановки', 1000, old?.stop_command ?? ''),
  };
}

export class ProfileRepository {
  private db: Db;
  constructor(db: Db) { this.db = db; }

  list(appId: number): ProfileRecord[] { return this.db.prepare('SELECT * FROM profiles WHERE app_id = ? ORDER BY id').all(appId) as unknown as ProfileRecord[]; }

  get(appId: number, id: number): ProfileRecord {
    const row = this.db.prepare('SELECT * FROM profiles WHERE id = ? AND app_id = ?').get(id, appId) as ProfileRecord | undefined;
    if (!row) throw new UserError('Профиль не найден', 404, 'not_found');
    return row;
  }

  create(appId: number, fields: ProfileFields): ProfileRecord {
    const count = (this.db.prepare('SELECT COUNT(*) AS c FROM profiles WHERE app_id = ?').get(appId) as { c: number }).c;
    if (count >= 30) throw new UserError('У приложения не больше 30 профилей', 409, 'too_many_profiles');
    const result = this.db.prepare('INSERT INTO profiles (app_id, name, command, runtime_path, env_json, note, launch_json, stop_command) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(appId, fields.name, fields.command, fields.runtime_path, fields.env_json, fields.note, fields.launch_json, fields.stop_command);
    return this.get(appId, Number(result.lastInsertRowid));
  }

  update(appId: number, id: number, fields: ProfileFields): ProfileRecord {
    this.get(appId, id);
    this.db.prepare('UPDATE profiles SET name = ?, command = ?, runtime_path = ?, env_json = ?, note = ?, launch_json = ?, stop_command = ? WHERE id = ? AND app_id = ?')
      .run(fields.name, fields.command, fields.runtime_path, fields.env_json, fields.note, fields.launch_json, fields.stop_command, id, appId);
    return this.get(appId, id);
  }

  delete(appId: number, id: number): void { this.get(appId, id); this.db.prepare('DELETE FROM profiles WHERE id = ? AND app_id = ?').run(id, appId); }
}
