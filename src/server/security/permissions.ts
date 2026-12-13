// Права доступа.
//
// Что изменилось по сравнению со старой версией:
//  - Раньше все маршруты API были описаны в одной большой таблице регулярных выражений (ROUTE_RULES), отдельно от самих
//    обработчиков. Забыть добавить маршрут в таблицу было легко, а понять, какое право у какого маршрута, — трудно.
//    Теперь право указывается ПРЯМО при объявлении маршрута, а маршрут без права не регистрируется вообще
//    («запрещено по умолчанию» обеспечивается самим роутером, см. будущий модуль http/router).
//  - Нет глобального состояния: каталог прав — это объект PermissionRegistry. Расширения (например, «Игроки» для Minecraft)
//    добавляют свои права в реестр при загрузке, не изменяя код ядра.
//
// Как считаются права пользователя: права роли + индивидуально выданные (grant) − индивидуально отобранные (revoke).
// Администратор всегда имеет все права.

export interface PermissionItem {
  id: string;
  title: string;
  /** Право, фактически позволяющее выполнять код на сервере (прямо или подменой файлов запуска). Помечается ⚠ в интерфейсе. */
  danger?: boolean;
}

export interface PermissionGroup {
  id: string;
  title: string;
  items: PermissionItem[];
}

export interface RoleDefinition {
  title: string;
  permissions: string[];
}

export interface Overrides {
  grant: string[];
  revoke: string[];
}

export interface UserLike {
  role: string;
  perms_json?: string;
  overrides?: Overrides;
}

const FILE_ACTIONS = ['upload', 'download', 'mkdir', 'rename', 'move_copy', 'delete', 'edit', 'extract', 'disks'];

export function corePermissionGroups(): PermissionGroup[] {
  return [
    { id: 'panel', title: 'Панель', items: [{ id: 'panel.view', title: 'Просмотр панели (главная страница)' }] },
    { id: 'apps', title: 'Приложения', items: [
      { id: 'apps.view', title: 'Просмотр списка приложений' },
      { id: 'apps.create', title: 'Создание приложений', danger: true },
      { id: 'apps.edit', title: 'Редактирование настроек приложений', danger: true },
      { id: 'apps.delete', title: 'Удаление приложений' },
      { id: 'apps.control', title: 'Запуск и остановка' },
      { id: 'apps.restart', title: 'Перезапуск' },
      { id: 'apps.console', title: 'Отправка команд в консоль приложения', danger: true },
    ] },
    { id: 'logs', title: 'Логи', items: [
      { id: 'logs.view', title: 'Просмотр логов и консоли' },
      { id: 'logs.clear', title: 'Очистка логов' },
    ] },
    { id: 'files', title: 'Файлы', items: [
      { id: 'files.view', title: 'Просмотр файлов и папок' },
      { id: 'files.upload', title: 'Загрузка файлов', danger: true },
      { id: 'files.download', title: 'Скачивание файлов' },
      { id: 'files.mkdir', title: 'Создание папок и файлов' },
      { id: 'files.rename', title: 'Переименование' },
      { id: 'files.move_copy', title: 'Перемещение и копирование' },
      { id: 'files.delete', title: 'Удаление файлов и папок' },
      { id: 'files.edit', title: 'Редактирование содержимого файлов', danger: true },
      { id: 'files.extract', title: 'Распаковка архивов', danger: true },
      { id: 'files.disks', title: 'Доступ к дискам компьютера (вне хранилища проектов)', danger: true },
    ] },
    { id: 'backups', title: 'Резервные копии', items: [
      { id: 'backups.view', title: 'Просмотр резервных копий' },
      { id: 'backups.create', title: 'Создание резервных копий' },
      { id: 'backups.restore', title: 'Восстановление из копии', danger: true },
      { id: 'backups.delete', title: 'Удаление резервных копий' },
    ] },
    { id: 'tasks', title: 'Задачи по расписанию', items: [
      { id: 'tasks.view', title: 'Просмотр задач' },
      { id: 'tasks.manage', title: 'Создание, изменение и запуск задач', danger: true },
    ] },
    { id: 'system', title: 'Система', items: [
      { id: 'system.view', title: 'Сведения о компьютере и дисках' },
      { id: 'runtimes.view', title: 'Среды выполнения (Java, Node.js, Python…)' },
      { id: 'audit.view', title: 'Журнал действий' },
      { id: 'docker.manage', title: 'Управление Docker', danger: true },
    ] },
    { id: 'admin', title: 'Администрирование', items: [
      { id: 'users.manage', title: 'Управление пользователями (создание, удаление, пароли)', danger: true },
      { id: 'users.permissions', title: 'Создание и изменение прав пользователей', danger: true },
      { id: 'settings.manage', title: 'Глобальные настройки панели (подключение серверов, config.json)', danger: true },
    ] },
  ];
}

/** «Для X нужно ещё Y»: выдали загрузку файлов — значит, нужен и просмотр папок. */
function coreImplications(): Record<string, string[]> {
  return {
    'apps.create': ['apps.view'], 'apps.edit': ['apps.view'], 'apps.delete': ['apps.view'],
    'apps.control': ['apps.view'], 'apps.restart': ['apps.view'],
    'apps.console': ['apps.view', 'logs.view'],
    'logs.clear': ['logs.view'],
    'backups.create': ['backups.view'], 'backups.restore': ['backups.view'], 'backups.delete': ['backups.view'],
    'tasks.manage': ['tasks.view'],
    'users.permissions': ['users.manage'],
    ...Object.fromEntries(FILE_ACTIONS.map(action => [`files.${action}`, ['files.view']])),
  };
}

export class PermissionRegistry {
  groups: PermissionGroup[];
  implies: Record<string, string[]>;
  roles: Record<string, RoleDefinition>;
  private titles = new Map<string, string>();

  constructor() {
    this.groups = [];
    this.implies = coreImplications();
    this.roles = {
      admin: { title: 'Администратор', permissions: [] }, // заполняется ниже: у администратора — всё
      operator: { title: 'Оператор', permissions: [
        'panel.view', 'apps.view', 'apps.control', 'apps.restart', 'apps.console', 'logs.view', 'logs.clear',
        'files.view', 'files.upload', 'files.download', 'files.mkdir', 'files.rename', 'files.delete', 'files.edit',
        'backups.view', 'backups.create', 'backups.restore',
      ] },
      viewer: { title: 'Только просмотр', permissions: ['panel.view', 'apps.view', 'logs.view'] },
    };
    for (const group of corePermissionGroups()) this.addGroup(group);
  }

  /** Добавляет группу прав (используется ядром и расширениями). Повторный идентификатор — ошибка программиста. */
  addGroup(group: PermissionGroup, options: { implies?: Record<string, string[]>; roleGrants?: Record<string, string[]> } = {}): void {
    for (const item of group.items) {
      if (this.titles.has(item.id)) throw new Error(`Право «${item.id}» уже зарегистрировано`);
      this.titles.set(item.id, item.title);
    }
    this.groups.push(group);
    Object.assign(this.implies, options.implies ?? {});
    for (const [role, ids] of Object.entries(options.roleGrants ?? {})) this.roles[role].permissions.push(...ids);
    this.roles.admin.permissions = this.allIds();
  }

  allIds(): string[] { return [...this.titles.keys()]; }
  has(id: string): boolean { return this.titles.has(id); }
  roleIds(): string[] { return Object.keys(this.roles); }
  title(id: string): string { return this.titles.get(id) ?? id; }
  describe(ids: string[]): string { return ids.map(id => `«${this.title(id)}»`).join(', '); }

  /** Добавляет к набору прав всё, что из них следует. Неизвестные права отбрасываются. */
  withImplied(ids: Iterable<string>): Set<string> {
    const result = new Set<string>();
    const visit = (id: string) => {
      if (!this.titles.has(id) || result.has(id)) return;
      result.add(id);
      for (const implied of this.implies[id] ?? []) visit(implied);
    };
    for (const id of ids) visit(id);
    return result;
  }

  /** Читает индивидуальные права из users.perms_json; повреждённое значение = нет индивидуальных прав. */
  parseOverrides(json: string | undefined | null): Overrides {
    let data: unknown = {};
    try { data = JSON.parse(json || '{}') ?? {}; } catch { /* повреждённое значение игнорируем */ }
    return this.sanitizeOverrides(data as { grant?: unknown; revoke?: unknown });
  }

  sanitizeOverrides(data: { grant?: unknown; revoke?: unknown } | null | undefined): Overrides {
    const clean = (list: unknown): string[] => [...new Set((Array.isArray(list) ? list : []).map(String))].filter(id => this.titles.has(id));
    const grant = clean(data?.grant);
    const revoke = clean(data?.revoke).filter(id => !grant.includes(id));
    return { grant, revoke };
  }

  /** Итоговый набор прав: роль + grant − revoke (+ следствия). Администратор — всё. */
  effective(user: UserLike | null | undefined): Set<string> {
    if (!user) return new Set();
    if (user.role === 'admin') return new Set(this.allIds());
    const role = this.roles[user.role];
    const base = new Set<string>(role ? role.permissions : []);
    const overrides = user.overrides ?? this.parseOverrides(user.perms_json);
    overrides.grant.forEach(id => base.add(id));
    overrides.revoke.forEach(id => base.delete(id));
    const result = this.withImplied(base);
    // «Отозвано» сильнее следствий: если явно убрали просмотр файлов, остальные файловые права не вернут его обратно
    overrides.revoke.forEach(id => result.delete(id));
    return result;
  }
}
