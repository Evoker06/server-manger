// Загрузчик расширений. Расширение добавляет в панель отдельные возможности: свои права, свои маршруты (/api/ext/<имя>/…).
//
// Включаются расширения параметром extensions.enabled в config.json, например ["minecraft"]. Встроенные расширения подключаются
// из программы; расширения-папки лежат в extensions/<имя>/index.mjs и экспортируют функцию register(api).
// Интерфейс расширения входит в веб-интерфейс панели (web/), а не подгружается из интернета: так строгая политика безопасности
// браузера (CSP) остаётся строгой. Следствие: интерфейс стороннего расширения требует добавления файлов в web/.
// Ошибка в одном расширении не останавливает панель: оно просто не включается, причина пишется в журнал и показывается в «Настройках».

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AppRepository } from '../apps/app-repository.ts';
import type { ProcessManager } from '../apps/process-manager.ts';
import type { Config } from '../config/config-store.ts';
import type { Logger } from '../http/http-utils.ts';
import type { RouteDefinition, Router } from '../http/router.ts';
import type { PermissionGroup, PermissionRegistry } from '../security/permissions.ts';

export interface ExtensionApi {
  name: string;
  config: Config;
  logger: Logger;
  apps: AppRepository;
  manager: ProcessManager;
  audit: (username: string, action: string, details: string, ip?: string) => void;
  /** Папка для данных расширения (кэш и т. п.). */
  dataDir: string;
  fetchFn?: typeof fetch;
  /** Добавляет маршрут; путь автоматически получает префикс /api/ext/<имя>. */
  route(definition: RouteDefinition): void;
}

export interface Extension {
  name: string;
  title: string;
  /** Группа прав расширения — регистрируется ДО маршрутов (маршрут с неизвестным правом не создастся). */
  permissions?: { group: PermissionGroup; implies?: Record<string, string[]>; roleGrants?: Record<string, string[]> };
  register(api: ExtensionApi): void | Promise<void>;
}

export type ExtensionState = { name: string; title: string; enabled: boolean; error: string | null };

export async function loadExtensions(deps: {
  names: string[]; permissions: PermissionRegistry; router: Router; config: Config; logger: Logger; apps: AppRepository; manager: ProcessManager;
  audit: ExtensionApi['audit']; dataDir: string; extensionsDir: string; builtins: Extension[]; fetchFn?: typeof fetch;
}): Promise<ExtensionState[]> {
  const states: ExtensionState[] = [];
  for (const name of deps.names) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(name)) { states.push({ name, title: name, enabled: false, error: 'Недопустимое имя расширения' }); continue; }
    let extension: Extension | undefined = deps.builtins.find(item => item.name === name);
    try {
      if (!extension) {
        const entry = path.join(deps.extensionsDir, name, 'index.mjs');
        if (!fs.existsSync(entry)) throw new Error(`Расширение не найдено (ожидается встроенное или файл ${entry})`);
        const module = await import(pathToFileURL(entry).href);
        if (typeof module.register !== 'function') throw new Error('В index.mjs нет функции register(api)');
        extension = { name, title: String(module.title ?? name), permissions: module.permissions, register: module.register };
      }
      if (extension.permissions) deps.permissions.addGroup(extension.permissions.group, { implies: extension.permissions.implies, roleGrants: extension.permissions.roleGrants });
      const prefix = `/api/ext/${extension.name}`;
      await extension.register({
        name: extension.name, config: deps.config, logger: deps.logger, apps: deps.apps, manager: deps.manager, audit: deps.audit, fetchFn: deps.fetchFn,
        dataDir: path.join(deps.dataDir, 'ext', extension.name),
        route: definition => deps.router.add({ ...definition, path: prefix + definition.path }),
      });
      states.push({ name, title: extension.title, enabled: true, error: null });
      deps.logger.info(`Расширение «${extension.title}» включено`);
    } catch (error) {
      deps.logger.error(`Расширение «${name}» не включено`, error);
      states.push({ name, title: extension?.title ?? name, enabled: false, error: (error as Error).message });
    }
  }
  return states;
}
