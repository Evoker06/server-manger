// «Места» файлового менеджера: общая папка серверов, диски компьютера и папки приложений. Нужны, чтобы человек видел, куда можно зайти,
// и чтобы выбор расположения проекта работал на любом диске. Диски показываются только тем, у кого есть право files.disks.

import path from 'node:path';
import type { DiskRegistry } from '../../files/disks.ts';
import type { AuthUser } from '../../security/auth-service.ts';
import type { Router } from '../router.ts';

export function registerPlacesRoutes(deps: { router: Router; disks: DiskRegistry; serversRoot: string; platform?: string }): void {
  const { router, disks } = deps;
  router.add({
    method: 'GET', path: '/api/files/places', access: { permission: 'files.view' },
    handler: async ctx => {
      const user = ctx.user as AuthUser;
      const withDisks = user.permissions.has('files.disks');
      ctx.json(200, {
        platform: deps.platform ?? process.platform,
        separator: path.sep,
        serversRoot: path.resolve(deps.serversRoot),
        disksAllowed: withDisks,
        disks: withDisks ? await disks.refresh(true) : [],
      });
    },
  });
}
