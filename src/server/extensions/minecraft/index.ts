// Расширение «Игроки» для серверов Minecraft: белый список, операторы, баны, «полиция» (CoreProtect через LuckPerms), головы скинов.
//
// Как это работает:
//  - пока сервер ЗАПУЩЕН, все действия выполняются командами в его консоль (whitelist add, op, ban, lp …): если править файлы у работающего
//    сервера, он перезапишет их своими данными;
//  - пока сервер ОСТАНОВЛЕН, правятся сами файлы whitelist.json, ops.json, banned-players.json (UUID — по правилу сервера или от Mojang);
//  - ник проверяется строгим шаблоном, причина бана очищается от переводов строк: из текста нельзя сделать вторую команду консоли;
//  - если LuckPerms или CoreProtect не установлены, об этом сообщается, остальное работает.
//  - в списке — только те, кто в белом списке, а также операторы и забаненные; кто убран из белого списка и ничем больше не выделен, из панели исчезает;
//  - «полиция» = права CoreProtect: /co inspect, /co lookup, /co near. Статус берётся из файлов LuckPerms (если они есть), иначе из записи панели
//    (кому она выдала права или проверила их); после выдачи и снятия панель спрашивает LuckPerms и сообщает, подтвердил ли он результат.
// ВАЖНО: команды LuckPerms, их ответы и список прав CoreProtect написаны по документации плагинов и проверены только на имитации консоли.
// Проверьте на настоящем сервере (см. docs/EXTENSIONS.md).

import fs from 'node:fs';
import path from 'node:path';
import { UserError } from '../../common/errors.ts';
import type { AppRecord } from '../../apps/app-types.ts';
import type { AuthUser } from '../../security/auth-service.ts';
import type { RouteContext } from '../../http/router.ts';
import { asObject } from '../../http/validate.ts';
import type { Extension, ExtensionApi } from '../loader.ts';
import { HeadService } from './heads.ts';
import { collectOutput, parsePermissionCheck } from './luckperms.ts';
import { PoliceStore } from './police.ts';
import { PLAYER_NAME, mojangUuid, offlineUuid } from './uuid.ts';

/** Права «полиции»: /co inspect, /co lookup и /co near. Больше ничего панель не выдаёт. */
export const POLICE_PERMISSIONS = ['coreprotect.inspect', 'coreprotect.lookup', 'coreprotect.lookup.near'];
/** Права, которые выдавали прежние версии панели (откат и восстановление блоков, справка): при снятии «полиции» убираются и они. */
export const LEGACY_POLICE_PERMISSIONS = ['coreprotect.rollback', 'coreprotect.restore', 'coreprotect.help', 'coreprotect.near'];
/** Право, по которому определяется, «полиция» ли игрок. */
const POLICE_MARK = 'coreprotect.inspect';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
export const ACTIONS = ['whitelist-add', 'whitelist-remove', 'op', 'deop', 'ban', 'pardon'] as const;
type Action = (typeof ACTIONS)[number];

interface PlayerEntry { uuid?: string; name?: string; level?: number; reason?: string; created?: string; expires?: string; source?: string; bypassesPlayerLimit?: boolean }

function readList(file: string): PlayerEntry[] {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  if (!text.trim()) return [];
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new UserError(`Файл ${path.basename(file)} повреждён (это не JSON). Исправьте или удалите его.`, 409, 'broken_file'); }
  if (!Array.isArray(data)) throw new UserError(`Файл ${path.basename(file)} имеет неожиданный вид`, 409, 'broken_file');
  return data as PlayerEntry[];
}

function writeList(file: string, list: PlayerEntry[]): void {
  const temporary = `${file}.sm-${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(list, null, 2) + '\n');
  fs.renameSync(temporary, file);
}

function readProperties(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  try { for (const line of fs.readFileSync(path.join(dir, 'server.properties'), 'utf8').split(/\r?\n/)) { const match = /^([^#=\s][^=]*)=(.*)$/.exec(line); if (match) result[match[1].trim()] = match[2].trim(); } } catch { /* файла нет — значения по умолчанию */ }
  return result;
}

const hasPlugin = (dir: string, prefix: string): boolean => { try { return fs.readdirSync(path.join(dir, 'plugins')).some(name => name.toLowerCase().startsWith(prefix) && name.toLowerCase().endsWith('.jar')); } catch { return false; } };

/** Есть ли у игрока права CoreProtect — по файлам LuckPerms (хранилище yaml/json). Для баз H2/SQLite/MySQL заранее ответить нельзя: null. */
function policeStatus(dir: string, uuid: string | undefined): boolean | null {
  if (!uuid) return null;
  for (const [folder, extension] of [['yaml-storage', 'yml'], ['json-storage', 'json']]) {
    const users = path.join(dir, 'plugins', 'LuckPerms', folder, 'users');
    if (!fs.existsSync(users)) continue;
    try { return /coreprotect\.(inspect|lookup)/i.test(fs.readFileSync(path.join(users, `${uuid}.${extension}`), 'utf8')); } catch { return false; }
  }
  return null;
}

const cleanReason = (value: unknown): string => (typeof value === 'string' ? value : '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200);

export function createMinecraftExtension(): Extension {
  return {
    name: 'minecraft',
    title: 'Игроки Minecraft',
    permissions: {
      group: {
        id: 'minecraft', title: 'Minecraft: игроки',
        items: [
          { id: 'minecraft.view', title: 'Просмотр игроков, белого списка и банов' },
          { id: 'minecraft.manage', title: 'Белый список, операторы, баны', danger: true },
          { id: 'minecraft.police', title: 'Выдача прав «полиции» (CoreProtect)', danger: true },
        ],
      },
      implies: { 'minecraft.manage': ['minecraft.view'], 'minecraft.police': ['minecraft.view'] },
      roleGrants: { operator: ['minecraft.view', 'minecraft.manage'] },
    },

    register(api: ExtensionApi) {
      const heads = new HeadService({ cacheDir: path.join(api.dataDir, 'heads'), fetchFn: api.fetchFn });
      const policeStore = new PoliceStore(api.dataDir);
      const me = (ctx: RouteContext) => (ctx.user as AuthUser).username;

      const findApp = (ctx: RouteContext): AppRecord => {
        const id = Number(ctx.params.app);
        const app = Number.isInteger(id) ? api.apps.get(id) : undefined;
        if (!app) throw new UserError('Приложение не найдено', 404, 'not_found');
        if (app.type !== 'minecraft') throw new UserError('Это приложение — не сервер Minecraft', 409, 'wrong_app_type');
        if (!fs.existsSync(app.working_dir)) throw new UserError('Рабочая папка сервера не найдена', 409, 'working_dir_missing');
        return app;
      };

      /** Все известные серверу ники с UUID: белый список, операторы, баны и кэш игроков (кэш нужен только чтобы узнать UUID). */
      const knownUuids = (dir: string): Map<string, string> => {
        const known = new Map<string, string>();
        for (const file of ['whitelist.json', 'ops.json', 'banned-players.json', 'usercache.json']) {
          let list: PlayerEntry[] = [];
          try { list = readList(path.join(dir, file)); } catch { /* повреждённый файл не должен ломать страницу */ }
          for (const item of list) if (item.name && item.uuid && !known.has(item.name.toLowerCase())) known.set(item.name.toLowerCase(), item.uuid);
        }
        return known;
      };
      const rolesOf = (dir: string, name: string): { op: boolean; banned: boolean } => {
        const has = (file: string) => { try { return readList(path.join(dir, file)).some(item => String(item.name ?? '').toLowerCase() === name.toLowerCase()); } catch { return false; } };
        return { op: has('ops.json'), banned: has('banned-players.json') };
      };

      api.route({
        method: 'GET', path: '/apps/:app/players', access: { permission: 'minecraft.view' },
        handler: ctx => {
          const app = findApp(ctx);
          const dir = app.working_dir;
          const whitelist = readList(path.join(dir, 'whitelist.json'));
          const ops = readList(path.join(dir, 'ops.json'));
          const bans = readList(path.join(dir, 'banned-players.json'));
          const uuids = knownUuids(dir);
          const players = new Map<string, { name: string; uuid?: string; whitelisted: boolean; op: { level: number } | null; banned: { reason: string; created: string; expires: string } | null }>();
          const entry = (name: string, uuid?: string) => {
            const key = name.toLowerCase();
            if (!players.has(key)) players.set(key, { name, uuid, whitelisted: false, op: null, banned: null });
            const player = players.get(key)!;
            if (uuid && !player.uuid) player.uuid = uuid;
            return player;
          };
          // В списке — только белый список, операторы и баны. Игрок, которого убрали из белого списка и который ничем больше не выделен, исчезает:
          // раньше сюда добавлялся весь кэш игроков сервера (usercache.json), и «удалённые» оставались в панели навсегда.
          for (const item of whitelist) if (item.name) entry(item.name, item.uuid).whitelisted = true;
          for (const item of ops) if (item.name) entry(item.name, item.uuid).op = { level: Number(item.level) || 4 };
          for (const item of bans) if (item.name) entry(item.name, item.uuid).banned = { reason: String(item.reason ?? ''), created: String(item.created ?? ''), expires: String(item.expires ?? 'forever') };
          const list = [...players.values()].map(player => {
            const uuid = player.uuid ?? uuids.get(player.name.toLowerCase());
            const fromFiles = policeStatus(dir, uuid);
            const record = policeStore.get(app.id, { uuid, name: player.name });
            const police: boolean | null = fromFiles ?? (record ? record.granted : null);
            return { ...player, uuid, police, policeSource: fromFiles !== null ? 'luckperms' : record ? 'panel' : null };
          }).sort((a, b) => a.name.localeCompare(b.name));
          ctx.json(200, {
            running: api.manager.isRunning(app.id),
            onlineMode: readProperties(dir)['online-mode'] !== 'false',
            features: { luckperms: hasPlugin(dir, 'luckperms'), coreprotect: hasPlugin(dir, 'coreprotect') },
            players: list,
          });
        },
      });

      /** Игрока убрали из белого списка: если он больше не оператор и не забанен, его профиль исчезает из панели — вместе с записью о правах. */
      const forgetIfUnlisted = (app: AppRecord, name: string): void => {
        const roles = rolesOf(app.working_dir, name);
        if (!roles.op && !roles.banned) policeStore.forget(app.id, { uuid: knownUuids(app.working_dir).get(name.toLowerCase()), name });
      };

      api.route({
        method: 'POST', path: '/apps/:app/players/:action', access: { permission: 'minecraft.manage' },
        handler: async ctx => {
          const app = findApp(ctx);
          const action = ctx.params.action as Action;
          if (!ACTIONS.includes(action)) throw new UserError(`Действие: допустимо ${ACTIONS.join(', ')}`, 400, 'invalid_request');
          const body = asObject(await ctx.readJson());
          const name = body.name;
          if (typeof name !== 'string' || !PLAYER_NAME.test(name)) throw new UserError('Ник игрока: до 16 символов — латинские буквы, цифры и «_»', 400, 'invalid_name');
          const reason = action === 'ban' ? cleanReason(body.reason) : '';
          const running = api.manager.isRunning(app.id);

          if (running) {
            const command = { 'whitelist-add': `whitelist add ${name}`, 'whitelist-remove': `whitelist remove ${name}`, op: `op ${name}`, deop: `deop ${name}`, ban: `ban ${name}${reason ? ' ' + reason : ''}`, pardon: `pardon ${name}` }[action];
            api.manager.sendCommand(app.id, command);
            if (action === 'whitelist-remove') forgetIfUnlisted(app, name);
            api.audit(me(ctx), `mc_${action}`, `${app.name}: ${name}${reason ? ` (${reason})` : ''} — командой`, ctx.ip);
            ctx.json(200, { mode: 'command', message: 'Команда отправлена серверу. Результат смотрите в консоли.' });
            return;
          }

          const dir = app.working_dir;
          const fileOf = (file: string) => path.join(dir, file);
          const sameName = (entry: PlayerEntry) => String(entry.name ?? '').toLowerCase() === name.toLowerCase();
          const needUuid = async (): Promise<string> => {
            if (name.startsWith('.')) throw new UserError('Для игроков Bedrock (ник с точкой) запустите сервер: UUID выдаёт Floodgate', 409, 'server_required');
            if (readProperties(dir)['online-mode'] === 'false') return offlineUuid(name);
            let uuid: string | null;
            try { uuid = await mojangUuid(name, api.fetchFn); } catch (error) { throw new UserError(`Не удалось узнать UUID у Mojang (${(error as Error).message}). Попробуйте позже или запустите сервер.`, 502, 'mojang_unavailable'); }
            if (!uuid) throw new UserError(`Игрока «${name}» не существует`, 404, 'player_not_found');
            return uuid;
          };

          if (action === 'whitelist-add' || action === 'op' || action === 'ban') {
            const file = fileOf(action === 'whitelist-add' ? 'whitelist.json' : action === 'op' ? 'ops.json' : 'banned-players.json');
            const list = readList(file);
            if (list.some(sameName)) throw new UserError(`«${name}» уже в этом списке`, 409, 'conflict');
            const uuid = await needUuid();
            const created = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' +0000');
            list.push(action === 'whitelist-add' ? { uuid, name } : action === 'op' ? { uuid, name, level: 4, bypassesPlayerLimit: false } : { uuid, name, created, source: 'Server Manager', expires: 'forever', reason: reason || 'Banned by an operator.' });
            writeList(file, list);
          } else {
            const file = fileOf(action === 'whitelist-remove' ? 'whitelist.json' : action === 'deop' ? 'ops.json' : 'banned-players.json');
            const list = readList(file);
            if (!list.some(sameName)) throw new UserError(`«${name}» нет в этом списке`, 404, 'not_found');
            writeList(file, list.filter(entry => !sameName(entry)));
            if (action === 'whitelist-remove') forgetIfUnlisted(app, name);
          }
          api.audit(me(ctx), `mc_${action}`, `${app.name}: ${name}${reason ? ` (${reason})` : ''} — в файле`, ctx.ip);
          ctx.json(200, { mode: 'file', message: 'Файл обновлён. Сервер применит изменение при запуске (белый список можно обновить командой whitelist reload).' });
        },
      });

      const policeRequest = async (ctx: RouteContext, needGrant: boolean) => {
        const app = findApp(ctx);
        const body = asObject(await ctx.readJson());
        if (typeof body.name !== 'string' || !PLAYER_NAME.test(body.name)) throw new UserError('Ник игрока: до 16 символов — латинские буквы, цифры и «_»', 400, 'invalid_name');
        if (needGrant && typeof body.grant !== 'boolean') throw new UserError('Поле «grant» должно быть true или false', 400, 'invalid_request');
        if (!hasPlugin(app.working_dir, 'luckperms')) throw new UserError('LuckPerms не установлен на этом сервере: права «полиции» выдать нечем', 409, 'plugin_missing');
        if (!hasPlugin(app.working_dir, 'coreprotect')) throw new UserError('CoreProtect не установлен на этом сервере', 409, 'plugin_missing');
        if (!api.manager.isRunning(app.id)) throw new UserError('Права LuckPerms выдаются и проверяются командами — сервер должен быть запущен', 409, 'server_required');
        const name = body.name;
        const uuid = knownUuids(app.working_dir).get(name.toLowerCase());
        // По UUID команда работает и для игрока, который ещё ни разу не заходил (по нику LuckPerms его не нашёл бы)
        return { app, name, uuid, who: uuid ?? name, grant: body.grant === true };
      };
      /** Спрашивает LuckPerms, есть ли у игрока право «полиции», и разбирает ответ консоли. */
      const askLuckPerms = async (app: AppRecord, who: string) => parsePermissionCheck(await collectOutput(api.manager, app.id, () => api.manager.sendCommand(app.id, `lp user ${who} permission check ${POLICE_MARK}`), { quietMs: 400, maxMs: 2500 }), POLICE_MARK);

      api.route({
        method: 'POST', path: '/apps/:app/police', access: { permission: 'minecraft.police' },
        handler: async ctx => {
          const { app, name, uuid, who, grant } = await policeRequest(ctx, true);
          const nodes = grant ? POLICE_PERMISSIONS : [...POLICE_PERMISSIONS, ...LEGACY_POLICE_PERMISSIONS];
          for (const node of nodes) api.manager.sendCommand(app.id, grant ? `lp user ${who} permission set ${node} true` : `lp user ${who} permission unset ${node}`);
          api.audit(me(ctx), grant ? 'mc_police_grant' : 'mc_police_revoke', `${app.name}: ${name}`, ctx.ip);

          // Подтверждение: LuckPerms выполняет команды не мгновенно, поэтому при несовпадении проверяем ещё раз
          await sleep(400);
          let result = await askLuckPerms(app, who);
          if (result.value !== null && result.value !== grant) { await sleep(800); result = await askLuckPerms(app, who); }
          if (result.value !== null && result.value !== grant || result.problem) {
            const why = result.problem ? `LuckPerms ответил: ${result.problem}` : `LuckPerms показывает, что права ${grant ? 'не выданы' : 'остались'}`;
            throw new UserError(`${why}. Команды отправлены, проверьте консоль сервера.`, 409, 'not_confirmed');
          }
          policeStore.set(app.id, { uuid, name }, grant, me(ctx));
          const confirmed = result.value === grant ? true : null;
          const message = grant
            ? `Права выданы: /co inspect, /co lookup, /co near.${confirmed ? ' LuckPerms подтвердил.' : ' Подтверждения в консоли дождаться не удалось — проверьте консоль сервера.'}`
            : `Права «полиции» сняты.${confirmed ? ' LuckPerms подтвердил.' : ' Подтверждения в консоли дождаться не удалось — проверьте консоль сервера.'}`;
          ctx.json(200, { mode: 'command', police: grant, confirmed, message });
        },
      });

      // «Проверить»: у игрока права могли выдать или снять не через панель — спрашиваем LuckPerms и запоминаем ответ
      api.route({
        method: 'POST', path: '/apps/:app/police/check', access: { permission: 'minecraft.police' },
        handler: async ctx => {
          const { app, name, uuid, who } = await policeRequest(ctx, false);
          const result = await askLuckPerms(app, who);
          if (result.value === null) throw new UserError(result.problem ? `LuckPerms ответил: ${result.problem}` : 'LuckPerms не ответил в консоли за 2,5 секунды (или ответ на другом языке). Проверьте права командой /lp user ' + name + ' permission info', 409, 'no_answer');
          policeStore.set(app.id, { uuid, name }, result.value, me(ctx));
          ctx.json(200, { police: result.value, message: result.value ? `У ${name} есть права «полиции».` : `У ${name} нет прав «полиции».` });
        },
      });

      api.route({
        method: 'GET', path: '/head/:size/:name', access: { permission: 'minecraft.view' },
        handler: async ctx => {
          const png = await heads.head(ctx.params.name, ctx.params.size, ctx.url.searchParams.get('uuid'));
          ctx.res.statusCode = 200;
          ctx.res.setHeader('Content-Type', 'image/png');
          ctx.res.setHeader('Content-Length', png.length);
          ctx.res.setHeader('Cache-Control', 'private, max-age=3600');
          ctx.res.end(png);
        },
      });
    },
  };
}
