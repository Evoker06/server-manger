// Страница «Настройки»: чтение и безопасное изменение config.json из интерфейса.
//
// Всё, что умеет схема (config/schema.ts), отдаётся интерфейсу вместе с описаниями и границами, поэтому страница настроек
// строится сама и не отстаёт от кода. Секреты показываются как ••••abcd; значение-маска при сохранении означает «не менять».
// Ошибка в ЛЮБОМ параметре отклоняет всё изменение целиком — файл остаётся как был. Перед записью делается копия.

import { ConfigError, UserError } from '../../common/errors.ts';
import { maskSecrets, saveConfigPatch, type Config } from '../../config/config-store.ts';
import { SCHEMA } from '../../config/schema.ts';
import type { Notifier } from '../../notifications/notifier.ts';
import type { AuthUser } from '../../security/auth-service.ts';
import type { Router } from '../router.ts';
import { asObject } from '../validate.ts';

/** Параметры, которые панель читает при каждом использовании: их изменение действует сразу. Остальные — после перезапуска. */
export const LIVE_FIELDS = new Set([
  'notifications.discordWebhookUrl',
  'notifications.telegramBotToken',
  'notifications.telegramChatId',
  'notifications.onAppCrash',
  'notifications.onAppStart',
  'notifications.onAgentLost',
  'notifications.discordAppsMode',
  'notifications.discordAllowedApps',
  'notifications.telegramAppsMode',
  'notifications.telegramAllowedApps',
  'backups.enabled',
  'backups.intervalHours',
  'backups.keep',
]);

export interface SettingsDeps {
  router: Router;
  config: Config;
  configFile: string;
  notifier: Notifier;
  audit: (username: string, action: string, details: string, ip?: string) => void;
  /** Перезапуск панели возможен, только если её запустила служба, которая поднимет её заново. */
  supervised: boolean;
  requestRestart: () => void;
}

export function registerSettingsRoutes(deps: SettingsDeps): void {
  const { router, config, configFile, notifier, audit } = deps;

  router.add({
    method: 'GET', path: '/api/settings', access: { permission: 'settings.manage' },
    handler: ctx => ctx.json(200, {
      schema: Object.fromEntries(Object.entries(SCHEMA).map(([section, spec]) => [section, { title: spec.title, fields: Object.fromEntries(Object.entries(spec.fields).map(([name, field]) => [name, { ...field, live: LIVE_FIELDS.has(`${section}.${name}`) }])) }])),
      values: maskSecrets(config),
      supervised: deps.supervised,
    }),
  });

  router.add({
    method: 'PUT', path: '/api/settings', access: { permission: 'settings.manage' },
    handler: async ctx => {
      const body = asObject(await ctx.readJson());
      const patch: Record<string, Record<string, unknown>> = {};
      for (const [section, values] of Object.entries(body)) patch[section] = asObject(values, `Раздел «${section}»`);
      let saved;
      try { saved = saveConfigPatch(configFile, patch); } catch (error) {
        if (error instanceof ConfigError) throw new UserError('Настройки не сохранены: ' + error.problems.join('; '), 400, 'invalid_config', { problems: error.problems });
        throw error;
      }
      const applied: string[] = [];
      const restart: string[] = [];
      for (const [section, spec] of Object.entries(SCHEMA)) {
        for (const field of Object.keys(spec.fields)) {
          const label = `${section}.${field}`;
          if (JSON.stringify(config[section][field]) === JSON.stringify(saved.config[section][field])) continue;
          if (LIVE_FIELDS.has(label)) { config[section][field] = saved.config[section][field]; applied.push(label); } else restart.push(label);
        }
      }
      // В журнал попадают только имена параметров: значения могут быть секретами
      audit((ctx.user as AuthUser).username, 'settings_update', [...applied, ...restart].join(', ') || 'без изменений', ctx.ip);
      ctx.json(200, { applied, restartRequired: restart, backup: saved.backup, values: maskSecrets(saved.config) });
    },
  });

  router.add({
    method: 'POST', path: '/api/settings/test-notification', access: { permission: 'settings.manage' },
    handler: async ctx => ctx.json(200, await notifier.test()),
  });

  router.add({
    method: 'POST', path: '/api/system/restart', access: { permission: 'settings.manage' },
    handler: ctx => {
      if (!deps.supervised) throw new UserError('Панель запущена вручную и сама не поднимется после остановки. Перезапустите её сами (закройте окно и запустите снова) или установите панель как службу.', 409, 'not_supervised');
      audit((ctx.user as AuthUser).username, 'panel_restart', '', ctx.ip);
      ctx.json(202, { ok: true });
      setTimeout(() => deps.requestRestart(), 300).unref(); // ответ должен успеть уйти
    },
  });
}