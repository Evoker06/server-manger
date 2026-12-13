// Маршруты файлов, связанные с приложениями: предпросмотр и выполнение удаления.
// Сами правила (какие приложения затронуты, что требует подтверждения) — в files/app-impact.ts и files/file-service.ts.

import { UserError } from '../../common/errors.ts';
import { sendFile } from '../../files/download.ts';
import { imageTypeOf } from '../../files/image-types.ts';
import { sendZip } from '../../files/zip-download.ts';
import type { FileManager } from '../../files/file-manager.ts';
import type { ExtractService } from '../../files/extract-service.ts';
import type { FileService } from '../../files/file-service.ts';
import type { TransferService } from '../../files/transfer-service.ts';
import type { UploadService } from '../../files/upload-service.ts';
import type { AuthUser } from '../../security/auth-service.ts';
import type { Router } from '../router.ts';
import { asObject, optionalChoice, optionalIntList, optionalScope, requiredString, stringList } from '../validate.ts';

function parseDeleteRequest(raw: unknown) {
  const body = asObject(raw);
  return {
    scope: optionalScope(body),
    paths: stringList(body, 'paths', { max: 1000, label: 'paths' }),
    acknowledgedAppIds: optionalIntList(body, 'acknowledgedAppIds', { max: 1000 }),
    afterDelete: optionalChoice(body, 'afterDelete', ['keep_marked', 'remove_apps'] as const),
  };
}

/** Область из адреса: ?app=5 (рабочая папка приложения) или ?disk=D:\ (диск; нужно особое право). */
function scopeFromQuery(url: URL): { app?: number; disk?: string } | undefined {
  const app = url.searchParams.get('app');
  const disk = url.searchParams.get('disk');
  if (app === null && disk === null) return undefined;
  const scope: { app?: number; disk?: string } = {};
  if (app !== null) {
    if (!/^\d+$/.test(app)) throw new UserError('Некорректный номер приложения', 400, 'invalid_request');
    scope.app = Number(app);
  }
  if (disk !== null) scope.disk = disk.slice(0, 260);
  return scope;
}

const toNumber = (value: string | null): number | undefined => (value !== null && /^\d+$/.test(value) ? Number(value) : undefined);

export function registerFileRoutes(deps: { router: Router; fileService: FileService; fileManager: FileManager; textEditMaxBytes: number; maxZipItems: number }): void {
  const { router, fileService, fileManager } = deps;
  const actor = (ctx: { user: unknown }) => ctx.user as AuthUser;

  router.add({
    method: 'GET', path: '/api/files', access: { permission: 'files.view' },
    handler: async ctx => {
      const q = ctx.url.searchParams;
      ctx.json(200, await fileManager.list(actor(ctx), { scope: scopeFromQuery(ctx.url), path: q.get('path') ?? '', query: q.get('q') ?? '', offset: toNumber(q.get('offset')), limit: toNumber(q.get('limit')) }));
    },
  });

  router.add({
    method: 'GET', path: '/api/files/content', access: { permission: 'files.view' },
    handler: async ctx => ctx.json(200, await fileManager.readText(actor(ctx), { scope: scopeFromQuery(ctx.url), path: ctx.url.searchParams.get('path') ?? '' })),
  });

  router.add({
    method: 'PUT', path: '/api/files/content', access: { permission: 'files.edit' },
    handler: async ctx => {
      // Лимит тела — размер редактируемого текста с запасом на экранирование символов в JSON
      const body = asObject(await ctx.readJson(deps.textEditMaxBytes * 2 + 65536));
      if (typeof body.content !== 'string') throw new UserError('Поле «content» должно быть текстом', 400, 'invalid_request');
      ctx.json(200, await fileManager.saveText(actor(ctx), {
        scope: optionalScope(body), path: requiredString(body, 'path'), content: body.content, expectedEtag: requiredString(body, 'expectedEtag', { max: 64 }), bom: body.bom === true,
      }, ctx.ip));
    },
  });

  for (const [route, method] of [['mkdir', 'mkdir'], ['create', 'createFile']] as const) {
    router.add({
      method: 'POST', path: `/api/files/${route}`, access: { permission: 'files.mkdir' },
      handler: async ctx => {
        const body = asObject(await ctx.readJson());
        ctx.json(201, await fileManager[method](actor(ctx), { scope: optionalScope(body), path: typeof body.path === 'string' ? body.path : '', name: requiredString(body, 'name', { max: 255 }) }, ctx.ip));
      },
    });
  }

  router.add({
    method: 'POST', path: '/api/files/rename', access: { permission: 'files.rename' },
    handler: async ctx => {
      const body = asObject(await ctx.readJson());
      ctx.json(200, await fileManager.rename(actor(ctx), {
        scope: optionalScope(body), path: requiredString(body, 'path'), newName: requiredString(body, 'newName', { max: 255 }), acknowledgedAppIds: optionalIntList(body, 'acknowledgedAppIds', { max: 1000 }),
      }, ctx.ip));
    },
  });

  // Папка или несколько элементов одним ZIP: /api/files/archive?path=a&path=b (путь можно повторять)
  router.add({
    method: 'GET', path: '/api/files/archive', access: { permission: 'files.download' },
    handler: async ctx => {
      const plan = await fileManager.prepareArchive(actor(ctx), { scope: scopeFromQuery(ctx.url), paths: ctx.url.searchParams.getAll('path') }, deps.maxZipItems);
      await sendZip(ctx.res, plan);
    },
  });

  // Скачивание обычной ссылкой: вход передаётся cookie (SameSite=Strict), поэтому ссылка работает только из самой панели
  router.add({
    method: 'GET', path: '/api/files/download', access: { permission: 'files.download' },
    handler: async ctx => {
      const { absolute, name } = await fileManager.prepareDownload(actor(ctx), { scope: scopeFromQuery(ctx.url), path: ctx.url.searchParams.get('path') ?? '' });
      await sendFile(ctx.req, ctx.res, absolute, { downloadName: name });
    },
  });

  // Предпросмотр картинки в окне просмотра: только форматы из белого списка, отдаётся «на месте», а не вложением
  router.add({
    method: 'GET', path: '/api/files/preview', access: { permission: 'files.view' },
    handler: async ctx => {
      const { absolute, name } = await fileManager.prepareDownload(actor(ctx), { scope: scopeFromQuery(ctx.url), path: ctx.url.searchParams.get('path') ?? '' });
      const contentType = imageTypeOf(name);
      if (!contentType) throw new UserError('Предпросмотр доступен для картинок: JPG, PNG, GIF, WebP, AVIF, BMP, ICO, SVG', 415, 'not_an_image');
      await sendFile(ctx.req, ctx.res, absolute, { downloadName: name, inline: { contentType } });
    },
  });

  // Окно предупреждения: что случится с приложениями, если удалить выбранное. Ничего не удаляет.
  router.add({
    method: 'POST', path: '/api/files/delete-preview', access: { permission: 'files.delete' },
    handler: async ctx => {
      const request = parseDeleteRequest(await ctx.readJson());
      ctx.json(200, fileService.previewDeletion(ctx.user as AuthUser, request));
    },
  });

  router.add({
    method: 'POST', path: '/api/files/delete', access: { permission: 'files.delete' },
    handler: async ctx => {
      const request = parseDeleteRequest(await ctx.readJson());
      ctx.json(200, await fileService.delete(ctx.user as AuthUser, request, ctx.ip));
    },
  });
}

/** Маршруты загрузки файлов частями (логика — в files/upload-service.ts). */
export function registerUploadRoutes(deps: { router: Router; uploads: UploadService }): void {
  const { router, uploads } = deps;
  const actor = (ctx: { user: unknown }) => ctx.user as AuthUser;

  router.add({
    method: 'POST', path: '/api/uploads', access: { permission: 'files.upload' },
    handler: async ctx => {
      const body = asObject(await ctx.readJson());
      ctx.json(201, await uploads.create(actor(ctx), {
        scope: optionalScope(body), path: typeof body.path === 'string' ? body.path : '', name: body.name, size: body.size, overwrite: body.overwrite === true, sha256: body.sha256,
      }));
    },
  });

  router.add({ method: 'GET', path: '/api/uploads/:id', access: { permission: 'files.upload' }, handler: ctx => ctx.json(200, uploads.status(actor(ctx), ctx.params.id)) });

  router.add({
    method: 'PUT', path: '/api/uploads/:id/chunk', access: { permission: 'files.upload' },
    handler: async ctx => {
      if (!String(ctx.req.headers['content-type'] ?? '').toLowerCase().startsWith('application/octet-stream')) {
        throw new UserError('Часть файла отправляется как application/octet-stream', 415, 'unsupported_media_type');
      }
      const offsetText = ctx.url.searchParams.get('offset');
      if (offsetText === null || !/^\d+$/.test(offsetText)) throw new UserError('Укажите смещение: ?offset=число', 400, 'invalid_request');
      ctx.json(200, await uploads.writeChunk(actor(ctx), ctx.params.id, Number(offsetText), ctx.req));
    },
  });

  router.add({
    method: 'POST', path: '/api/uploads/:id/complete', access: { permission: 'files.upload' },
    handler: async ctx => ctx.json(200, await uploads.complete(actor(ctx), ctx.params.id, asObject(await ctx.readJson()), ctx.ip)),
  });

  router.add({
    method: 'DELETE', path: '/api/uploads/:id', access: { permission: 'files.upload' },
    handler: ctx => { uploads.abort(actor(ctx), ctx.params.id); ctx.json(200, { ok: true }); },
  });
}

/** Маршруты копирования и перемещения (логика — в files/transfer-service.ts). */
export function registerTransferRoutes(deps: { router: Router; transfers: TransferService }): void {
  const { router, transfers } = deps;
  const actor = (ctx: { user: unknown }) => ctx.user as AuthUser;

  router.add({
    method: 'POST', path: '/api/transfers', access: { permission: 'files.move_copy' },
    handler: async ctx => {
      const body = asObject(await ctx.readJson());
      const mode = optionalChoice(body, 'mode', ['copy', 'move'] as const);
      if (!mode) throw new UserError('Укажите mode: "copy" или "move"', 400, 'invalid_request');
      const src = asObject(body.src, 'Поле «src»');
      const dst = asObject(body.dst, 'Поле «dst»');
      ctx.json(202, await transfers.start(actor(ctx), {
        mode,
        src: { scope: optionalScope(src), paths: stringList(src, 'paths', { max: 1000, label: 'src.paths' }) },
        dst: { scope: optionalScope(dst), path: typeof dst.path === 'string' ? dst.path : '' },
        overwrite: body.overwrite === true,
        acknowledgedAppIds: optionalIntList(body, 'acknowledgedAppIds', { max: 1000 }),
      }, ctx.ip));
    },
  });
  router.add({ method: 'GET', path: '/api/transfers', access: { permission: 'files.move_copy' }, handler: ctx => ctx.json(200, transfers.list(actor(ctx))) });
  router.add({ method: 'GET', path: '/api/transfers/:id', access: { permission: 'files.move_copy' }, handler: ctx => ctx.json(200, transfers.get(actor(ctx), ctx.params.id)) });
  router.add({ method: 'DELETE', path: '/api/transfers/:id', access: { permission: 'files.move_copy' }, handler: ctx => { transfers.cancel(actor(ctx), ctx.params.id); ctx.json(200, { ok: true }); } });
}

/** Маршрут распаковки ZIP (логика — в files/extract-service.ts). Возвращает номер задачи; ход — по GET /api/jobs/<номер>. */
export function registerExtractRoutes(deps: { router: Router; extracts: ExtractService }): void {
  deps.router.add({
    method: 'POST', path: '/api/files/extract', access: { permission: 'files.extract' },
    handler: async ctx => {
      const body = asObject(await ctx.readJson());
      ctx.json(202, await deps.extracts.start(ctx.user as AuthUser, {
        scope: optionalScope(body), path: requiredString(body, 'path'), mode: optionalChoice(body, 'mode', ['folder', 'here'] as const), overwrite: body.overwrite === true,
      }, ctx.ip));
    },
  });
}
