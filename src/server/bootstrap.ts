// Сборка панели из готовых частей. Здесь нет ни HTTP-логики, ни правил безопасности — только «что с чем соединить и в каком порядке».
// Функция createPanel не трогает процесс (сигналы, выход): это делает main.ts. Поэтому панель можно запускать и в тестах.

import path from 'node:path';
import type { Server } from 'node:http';
import { loadConfig, preparePaths, type Config, type LoadResult, type PanelPaths } from './config/config-store.ts';
import { createAuditWriter, openDatabase, type Db } from './db/database.ts';
import { createPasswordService } from './security/passwords.ts';
import { loadLegacyBcryptVerifier } from './security/legacy-bcrypt.ts';
import { ensureInitialAdmin, type InitialAdminResult } from './security/initial-admin.ts';
import { LoginLimiter } from './security/login-limiter.ts';
import { SessionService } from './security/sessions.ts';
import { AuthService } from './security/auth-service.ts';
import { PermissionRegistry } from './security/permissions.ts';
import { TicketStore } from './security/tickets.ts';
import { createPathGuard } from './files/path-guard.ts';
import { FileService } from './files/file-service.ts';
import { FileManager } from './files/file-manager.ts';
import { refreshDirectoryStates } from './files/app-impact.ts';
import { createHttpApp } from './http/app.ts';
import { createHttpServer } from './http/server.ts';
import { registerAuthRoutes, type WsTicketPayload } from './http/routes/auth-routes.ts';
import { registerExtractRoutes, registerFileRoutes, registerTransferRoutes, registerUploadRoutes } from './http/routes/file-routes.ts';
import { registerJobRoutes } from './http/routes/job-routes.ts';
import { ExtractService } from './files/extract-service.ts';
import { TransferService } from './files/transfer-service.ts';
import { UploadService } from './files/upload-service.ts';
import { registerAppRoutes } from './http/routes/app-routes.ts';
import { registerBackupRoutes } from './http/routes/backup-routes.ts';
import { BackupService } from './backups/backup-service.ts';
import { BackgroundJobs } from './common/jobs.ts';
import { AppRepository } from './apps/app-repository.ts';
import { refreshGeneratedCommands } from './apps/launch-refresh.ts';
import { LogStore } from './apps/log-store.ts';
import { ProcessManager } from './apps/process-manager.ts';
import { createRunRegistry } from './apps/process-tracker.ts';
import { findExternalInstance } from './apps/external-check.ts';
import { connectionIsHttps, consoleLogger, type Logger } from './http/http-utils.ts';
import { attachWebSocket } from './ws/websocket-server.ts';
import { ConsoleHub } from './ws/hub.ts';
import { checkRequestOrigin } from './security/origin-check.ts';
import { isSecureConnection } from './security/cookies.ts';
import type { AuthUser } from './security/auth-service.ts';
import { AppOrchestrator } from './apps/orchestrator.ts';
import { ProfileRepository } from './apps/profile-repository.ts';
import { Notifier } from './notifications/notifier.ts';
import { TaskScheduler } from './tasks/scheduler.ts';
import { registerTaskRoutes } from './http/routes/task-routes.ts';
import { SystemMonitor, type ExecFn } from './monitoring/system-monitor.ts';
import { registerSystemRoutes } from './http/routes/system-routes.ts';
import { registerSettingsRoutes } from './http/routes/settings-routes.ts';
import { UserService } from './security/user-service.ts';
import { registerUserRoutes } from './http/routes/user-routes.ts';
import { PanelBackup } from './ops/panel-backup.ts';
import { createPanelLogger } from './ops/panel-logger.ts';
import os from 'node:os';
import { DiskRegistry } from './files/disks.ts';
import { registerPlacesRoutes } from './http/routes/places-routes.ts';
import type { DiskInfo } from './monitoring/system-monitor.ts';
import { loadExtensions, type ExtensionState } from './extensions/loader.ts';
import { createMinecraftExtension } from './extensions/minecraft/index.ts';
import { AgentAuth, AgentService, connectionAddresses } from './agents/agent-service.ts';
import { PublicIp } from './security/geo.ts';
import { AgentAnnouncer, DiscoveryListener } from './agents/discovery.ts';
import { NodeManager } from './agents/node-manager.ts';
import { registerAgentRoutes, registerNodeRoutes } from './http/routes/agent-node-routes.ts';
import { DockerService, type DockerRunner } from './docker/docker-service.ts';
import { registerDockerRoutes, registerLaunchRoutes } from './http/routes/launch-docker-routes.ts';

export const PANEL_VERSION = '2.0.0-beta.2.5';

export interface Panel {
  config: Config;
  paths: PanelPaths;
  db: Db;
  server: Server;
  configLoad: LoadResult;
  configFile: string;
  notifier: Notifier;
  scheduler: TaskScheduler;
  monitor: SystemMonitor;
  panelBackup: PanelBackup;
  /** Заполнено только при самом первом запуске: пароль показывается один раз. */
  initialAdmin: InitialAdminResult;
  /** Предупреждения для показа при запуске. */
  notices: string[];
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

const MINUTE = 60_000;

export interface PanelOptions {
  root: string;
  logger?: Logger;
  /** Панель запущена службой, которая поднимет её после выхода (нужно для кнопки «Перезапустить панель»). */
  supervised?: boolean;
  /** Вызывается, когда из интерфейса запрошен перезапуск (только при supervised). */
  onRestart?: () => void;
  /** Подмена сетевых и системных вызовов — для тестов. */
  fetchFn?: typeof fetch;
  execFn?: ExecFn;
  dockerRunner?: DockerRunner;
  /** Список дисков; в тестах подменяется (на Linux настоящие диски — точки монтирования). */
  diskProvider?: () => Promise<DiskInfo[]>;
  /** Папка с веб-интерфейсом. По умолчанию web/ рядом с программой; null — не раздавать. */
  staticDir?: string | null;
  /** Адрес рассылки автопоиска агентов (в тестах — 127.0.0.1). */
  discoveryAddress?: string;
}

export async function createPanel(options: PanelOptions): Promise<Panel> {
  const root = path.resolve(options.root);
  const notices: string[] = [];

  // 1. Настройки и папки. Ошибка здесь (ConfigError) останавливает запуск с понятным сообщением.
  const configFile = path.join(root, 'config.json');
  const configLoad = loadConfig(configFile);
  const config = configLoad.config;
  const paths = preparePaths(config, root);
  // Журнал панели: файл с ротацией + консоль. Тесты передают свой «тихий» журнал.
  const logger = options.logger ?? createPanelLogger({ dir: paths.panelLogDir, level: config.logging.level, maxFileBytes: config.logging.maxFileMb * 1024 * 1024, keepFiles: config.logging.keepFiles });

  // 2. База данных и пользователи
  const db = openDatabase(path.join(paths.dataDir, 'panel.db'));
  const legacyVerifier = await loadLegacyBcryptVerifier();
  const passwords = createPasswordService({ legacyVerifier: legacyVerifier ?? undefined });
  if (!legacyVerifier) {
    const legacyUsers = db.prepare("SELECT COUNT(*) AS c FROM users WHERE password_hash LIKE '$2%'").get() as { c: number };
    if (legacyUsers.c > 0) notices.push(`У ${legacyUsers.c} пользователей пароли в старом формате, но пакет bcryptjs не установлен — войти они не смогут. Выполните: npm install`);
  }
  const initialAdmin = await ensureInitialAdmin(db, passwords);

  // 3. Безопасность
  const permissions = new PermissionRegistry();
  const sessions = new SessionService(db, { sessionHours: config.security.sessionHours });
  const limiter = new LoginLimiter({
    maxFailsPerIp: config.security.loginMaxFailsPerIp,
    maxFailsPerUser: config.security.loginMaxFailsPerUser,
    windowMs: config.security.loginWindowMinutes * MINUTE,
  });
  const publicIp = new PublicIp({ fetchFn: options.fetchFn });
  const auth = new AuthService({ db, passwords, limiter, sessions, permissions, minPasswordLength: config.security.minPasswordLength });
  const tickets = new TicketStore<WsTicketPayload>();

  // 4. Файлы
  const audit = createAuditWriter(db);
  // Диски: область {disk} в файловом менеджере. Системные каталоги закрыты, служебные файлы панели — тоже (path-guard).
  const monitor = new SystemMonitor({ exec: options.execFn });
  const disks = new DiskRegistry({ load: async force => (options.diskProvider ? options.diskProvider() : monitor.disks(force)) });
  void disks.refresh(false).catch(() => {});
  const pathGuard = createPathGuard({
    panelRoot: paths.root,
    fileRoot: paths.fileRoot,
    // Служебные папки панели закрыты для файлового менеджера целиком
    protectedPaths: [paths.dataDir, paths.uploadRoot, paths.panelLogDir, paths.panelBackupDir],
    allowExternalLinks: config.security.allowExternalLinks,
    hardware: { mountRoot: disk => disks.mountRoot(disk), blocked: real => disks.blocked(real) },
    findApp: id => db.prepare('SELECT working_dir FROM apps WHERE id = ?').get(id) as { working_dir: string } | undefined,
  });
  // Приложения и процессы. Файловый менеджер спрашивает у менеджера процессов, работает ли приложение: файлы работающего удалять нельзя.
  const apps = new AppRepository(db);
  for (const app of refreshGeneratedCommands(apps)) logger.info(`Команда приложения «${app.name}» обновлена по настройке конструктора запуска`);
  const logs = new LogStore(paths.logRoot, config.logging.appLogMaxMb * 1024 * 1024, error => logger.warn(`Не удаётся записать лог приложения: ${error.message}`));
  const manager = new ProcessManager({
    logs, findApp: id => apps.get(id), registry: createRunRegistry(db),
    preflight: app => findExternalInstance(app.working_dir), warn: message => logger.warn(message),
  });
  const orchestrator = new AppOrchestrator({ manager, repo: apps });
  const profiles = new ProfileRepository(db);
  const notifier = new Notifier({ settings: () => config.notifications, logger, origin: () => config.agent.name || os.hostname(), fetchFn: options.fetchFn });
  const detachNotifier = notifier.attach(manager);
  const fileService = new FileService({ db, pathGuard, isAppRunning: id => manager.isRunning(id), audit: (user, action, details, ip) => audit(user, action, details, ip) });

  // 5. HTTP
  // Режим агента: подключение одноразовым кодом и проверка подписанных запросов главной панели
  const agentService = new AgentService({ config, configFile, logger, version: PANEL_VERSION, pairedMarker: path.join(paths.dataDir, 'agent-paired') });
  agentService.ensureIdentity();
  // создаётся всегда: режим агента можно включить из интерфейса без перезапуска (проверка «включён ли» — внутри)
  const agentAuth = new AgentAuth({ service: agentService, permissions, config, logger });
  const staticDir = options.staticDir === undefined ? path.resolve(import.meta.dirname, '..', '..', 'web') : options.staticDir;
  const app = createHttpApp({ config, auth, permissions, logger, agentAuth, agentOnly: agentService.onlyMode, staticDir });
  registerAuthRoutes({ router: app.router, auth, tickets, config, audit: (user, action, details, ip) => audit(user, action, details, ip) });
  const textEditMaxBytes = config.limits.textEditMaxMb * 1024 * 1024;
  const fileManager = new FileManager({ db, pathGuard, isAppRunning: id => manager.isRunning(id), audit: (user, action, details, ip) => audit(user, action, details, ip), textEditMaxBytes });
  registerPlacesRoutes({ router: app.router, disks, serversRoot: paths.fileRoot });
  registerFileRoutes({ router: app.router, fileService, fileManager, textEditMaxBytes, maxZipItems: config.limits.maxZipItems });
  const uploads = new UploadService({
    pathGuard, uploadRoot: paths.uploadRoot, audit: (user, action, details, ip) => audit(user, action, details, ip),
    limits: {
      maxFileBytes: config.limits.maxFileGb * 1024 ** 3, chunkBytes: config.limits.uploadChunkMb * 1024 * 1024, minFreeBytes: config.limits.minFreeDiskMb * 1024 * 1024,
      sessionHours: config.limits.uploadSessionHours, maxActivePerUser: config.limits.maxActiveUploads, stallMs: config.timeouts.uploadStallSeconds * 1000,
    },
  });
  registerUploadRoutes({ router: app.router, uploads });
  const transfers = new TransferService({ db, pathGuard, isAppRunning: id => manager.isRunning(id), audit: (user, action, details, ip) => audit(user, action, details, ip), minFreeBytes: config.limits.minFreeDiskMb * 1024 * 1024 });
  registerTransferRoutes({ router: app.router, transfers });
  const jobs = new BackgroundJobs();
  const backups = new BackupService({
    backupRoot: paths.backupRoot, pathGuard, manager, findApp: id => apps.get(id), audit: (user, action, details) => audit(user, action, details),
    // Эти папки никогда не попадают в копию, даже если лежат внутри рабочей папки приложения
    excludeDirs: [paths.backupRoot, paths.logRoot, paths.uploadRoot, paths.dataDir, paths.panelLogDir, paths.panelBackupDir],
    compressionLevel: config.backups.compressionLevel, maxRestoreBytes: config.limits.maxExtractGb * 1024 ** 3, maxRestoreFiles: config.limits.maxExtractFiles,
  });
  registerBackupRoutes({ router: app.router, backups, apps, jobs });
  const extracts = new ExtractService({
    pathGuard, jobs, audit: (user, action, details, ip) => audit(user, action, details, ip),
    maxBytes: config.limits.maxExtractGb * 1024 ** 3, maxFiles: config.limits.maxExtractFiles, minFreeBytes: config.limits.minFreeDiskMb * 1024 * 1024,
    externalExtractors: config.limits.externalExtractors,
  });
  registerExtractRoutes({ router: app.router, extracts });
  registerJobRoutes({ router: app.router, jobs });
  registerAppRoutes({ router: app.router, repo: apps, manager, orchestrator, profiles, logs, audit: (user, action, details, ip) => audit(user, action, details, ip) });

  // Задачи по расписанию, пользователи, настройки, мониторинг, копии панели
  const scheduler = new TaskScheduler({ db, repo: apps, manager, orchestrator, backups, audit: (user, action, details) => audit(user, action, details), notify: message => notifier.send('task', { ...message, level: 'bad' }), logger });
  registerTaskRoutes({ router: app.router, scheduler, apps, audit: (user, action, details, ip) => audit(user, action, details, ip) });
  const users = new UserService({ db, passwords, permissions, sessions, audit: (user, action, details, ip) => audit(user, action, details, ip), minPasswordLength: config.security.minPasswordLength });
  registerUserRoutes({ router: app.router, users, permissions, db });
  const startedAt = Date.now();
  registerSystemRoutes({ router: app.router, monitor, apps, manager, db, version: PANEL_VERSION, startedAt });
  const panelBackup = new PanelBackup({ db, configFile, dir: paths.panelBackupDir, settings: () => config.backups, logger, audit: (user, action, details) => audit(user, action, details) });
  registerLaunchRoutes({ router: app.router });
  const nodes = new NodeManager({
    db, logger, audit: (user, action, details, ip) => audit(user, action, details, ip),
    onStateChange: (node, _from, to) => notifier.send('agent', to === 'offline'
      ? { title: 'Сервер не отвечает', level: 'bad', description: `Связь с «${node.name}» потеряна.`, fields: [{ name: 'Сервер', value: node.name, inline: true }] }
      : { title: 'Сервер снова на связи', level: 'good', description: `Связь с «${node.name}» восстановлена.`, fields: [{ name: 'Сервер', value: node.name, inline: true }] }),
  });
  const discovery = !agentService.onlyMode && config.servers.discovery ? new DiscoveryListener({ port: config.servers.discoveryPort, logger }) : null;
  let announcer: AgentAnnouncer | null = null;
  const startAnnouncer = () => {
    if (announcer || !agentService.enabled || !config.agent.announce) return;
    announcer = new AgentAnnouncer({ port: config.servers.discoveryPort, address: options.discoveryAddress, logger, announcement: () => ({ id: agentService.id, name: agentService.name, port: config.server.port, tls: false }) });
    announcer.start();
  };
  registerAgentRoutes({ router: app.router, agent: agentService, publicIp: () => publicIp.get(), onEnabled: startAnnouncer, audit: (user, action, details, ip) => audit(user, action, details, ip) });
  registerNodeRoutes({ router: app.router, nodes, discovery, audit: (user, action, details, ip) => audit(user, action, details, ip) });

  // Расширения добавляют свои права и маршруты. Встроенное «Игроки Minecraft» включено всегда (раздел виден только у Minecraft-проектов),
  // остальные — по списку extensions.enabled. Ошибка расширения не останавливает панель.
  const extensionStates: ExtensionState[] = await loadExtensions({
    names: [...new Set(['minecraft', ...config.extensions.enabled])], permissions, router: app.router, config, logger, apps, manager, audit: (user, action, details, ip) => audit(user, action, details, ip),
    dataDir: paths.dataDir, extensionsDir: path.resolve(import.meta.dirname, '..', '..', 'extensions'), builtins: [createMinecraftExtension()], fetchFn: options.fetchFn,
  });
  app.router.add({ method: 'GET', path: '/api/extensions', access: 'session', handler: ctx => ctx.json(200, extensionStates) });
  registerDockerRoutes({ router: app.router, docker: new DockerService(options.dockerRunner), audit: (user, action, details, ip) => audit(user, action, details, ip) });
  registerSettingsRoutes({ router: app.router, config, configFile, notifier, audit: (user, action, details, ip) => audit(user, action, details, ip), supervised: !!options.supervised, requestRestart: () => options.onRestart?.(),
  });
  app.router.add({ method: 'GET', path: '/api/panel-backups', access: { permission: 'settings.manage' }, handler: ctx => ctx.json(200, panelBackup.list()) });
  app.router.add({
    method: 'POST', path: '/api/panel-backups', access: { permission: 'settings.manage' },
    handler: async ctx => { const info = await panelBackup.create(); audit((ctx.user as AuthUser).username, 'panel_backup_manual', info.name, ctx.ip); ctx.json(201, info); },
  });
  const server = createHttpServer(app.handler, config);

  // 5б. WebSocket: консоль приложений в реальном времени. Подключение — только по одноразовому билету (его выдаёт /api/auth/ws-ticket).
  const hub = new ConsoleHub({
    manager, apps, resolveSession: sessionId => auth.authenticateSessionId(sessionId),
    maxConnectionsPerUser: config.websocket.maxConnectionsPerUser, recheckMs: config.websocket.sessionRecheckSeconds * 1000,
  });
  const sockets = attachWebSocket<{ user: AuthUser }>(server, {
    path: '/ws',
    connection: { maxPayloadBytes: config.websocket.maxPayloadKb * 1024, heartbeatMs: config.websocket.heartbeatSeconds * 1000, maxBufferedBytes: 4 * 1024 * 1024, maxMessagesPerSecond: 30 },
    // Защита от перехвата с чужого сайта: браузер сам прикладывает cookie ко всем запросам, поэтому источник подключения проверяется обязательно
    checkOrigin: request => {
      const secure = isSecureConnection(config.security.cookieSecure, connectionIsHttps(request, config.server.trustProxy));
      const verdict = checkRequestOrigin({ method: 'GET', headers: request.headers, publicUrl: config.server.publicUrl, allowedOrigins: config.server.allowedOrigins, usesCookieAuth: true, secure }, { websocket: true });
      return verdict.ok ? null : (verdict.reason ?? 'Источник отклонён');
    },
    authorize: (_request, url) => {
      const payload = tickets.redeem(url.searchParams.get('ticket')); // билет одноразовый: после этой строки он уже недействителен
      if (!payload) return null;
      const user = auth.authenticateSessionId(payload.sessionId);
      return user && user.id === payload.userId && !user.mustChangePassword ? { user } : null;
    },
    onConnection: (connection, context) => hub.handleConnection(connection, context),
  });

  // 6. Фоновые задачи, которые запускаются вместе с сервером
  let timers: NodeJS.Timeout[] = [];
  let stopped = false;

  const checkDirectories = () => {
    for (const change of refreshDirectoryStates(db)) {
      const text = change.to === 'missing'
        ? `Рабочая папка приложения «${change.appName}» не найдена (удалена или диск отключён)`
        : `Рабочая папка приложения «${change.appName}» снова доступна`;
      logger.warn(text);
    }
  };

  /** Запускает приложения с включённым автозапуском. Ошибка одного не мешает остальным и самой панели. */
  async function autoStartApps(): Promise<void> {
    for (const app of apps.list().filter(candidate => candidate.auto_start).reverse()) {
      if (manager.isRunning(app.id)) continue; // уже работает
      if (app.working_dir_state === 'missing') { logger.warn(`Автозапуск «${app.name}» пропущен: рабочая папка не найдена`); continue; }
      try { await orchestrator.startWithDependencies(app); } catch (error) {
        logger.warn(`Автозапуск «${app.name}» не удался: ${(error as Error).message}`);
        audit(null, 'autostart_failed', `${app.name}: ${(error as Error).message}`);
      }
    }
  }

  return {
    config, paths, db, server, configLoad, configFile, notifier, scheduler, monitor, panelBackup, initialAdmin, notices,

    start() {
      return new Promise((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException) => {
          if (error.code === 'EADDRINUSE') reject(new Error(`Порт ${config.server.port} уже занят другой программой. Измените server.port в config.json или остановите ту программу.`));
          else if (error.code === 'EACCES') reject(new Error(`Нет прав занять порт ${config.server.port}. На Linux порты ниже 1024 требуют прав администратора: используйте порт 3000 и nginx/Caddy.`));
          else reject(error);
        };
        server.once('error', onError);
        server.listen(config.server.port, config.server.host, () => {
          server.off('error', onError);
          checkDirectories();
          audit(null, 'startup', `порт ${config.server.port}`);
          logger.info(`Панель ${PANEL_VERSION} запущена: ${config.server.host}:${config.server.port}${agentService.enabled ? ` (режим агента${agentService.onlyMode ? ', только агент' : ''})` : ''}`);
          // Сначала находим то, что уже работает (панель могла упасть), и только потом автозапуск и расписание
          void manager.recover()
            .then(found => { for (const app of found) {
              logger.info(`Приложение «${app.name}» уже работает — повторно не запускается`);
              if (!stopped) notifier.send('start', {
                appId: String(app.id), title: 'Приложение обнаружено работающим', level: 'good',
                description: `«${app.name}» уже работает после запуска панели.`,
                fields: [{ name: 'Приложение', value: app.name, inline: true }],
              });
            } })
            .catch(error => logger.warn(`Проверка запущенных приложений не удалась: ${(error as Error).message}`))
            .then(() => { if (stopped) return; scheduler.start(); return autoStartApps(); });
          { const diskTimer = setInterval(() => { void disks.refresh(false).catch(() => {}); }, 60_000); diskTimer.unref(); timers.push(diskTimer); } // подключённые позже диски появляются в списке сами
          if (!agentService.onlyMode) nodes.start();
          void discovery?.start();
          startAnnouncer();
          if (agentService.enabled && !agentService.paired) {
            const { code } = agentService.createCode();
            const strings = connectionAddresses(config).map(address => `${address}#${code}`);
            logger.info(`АГЕНТ ЖДЁТ ПОДКЛЮЧЕНИЯ. Код: ${code} (действует 30 минут). В главной панели: «Серверы» → «Подключить сервер», строка подключения: ${strings.join('  или  ') || code}. Новый код: npm run agent-code`);
          }
          monitor.start();
          panelBackup.start();
          const abandoned = uploads.cleanupExpired();
          if (abandoned) logger.info(`Удалено заброшенных загрузок: ${abandoned}`);
          timers = [
            setInterval(() => sessions.purgeExpired(), 60 * MINUTE),
            setInterval(() => { const removed = uploads.cleanupExpired(); if (removed) logger.info(`Удалено заброшенных загрузок: ${removed}`); }, 30 * MINUTE),
            setInterval(() => tickets.purgeExpired(), MINUTE),
            setInterval(checkDirectories, 5 * MINUTE),
          ];
          timers.forEach(timer => timer.unref());
          const address = server.address() as { port: number };
          resolve({ host: config.server.host, port: address.port });
        });
      });
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      logger.info('Панель останавливается…');
      timers.forEach(clearInterval);
      scheduler.stop();
      nodes.stop();
      discovery?.stop();
      (announcer as AgentAnnouncer | null)?.stop();
      monitor.stop();
      panelBackup.stop();
      detachNotifier();
      hub.stop();
      sockets.closeAll(1001, 'Панель останавливается');
      // server.close() ждёт и WebSocket-соединения тоже, поэтому клиентам даём немного времени ответить, затем обрываем
      const wsForced = setTimeout(() => sockets.terminateAll(), 1500);
      server.closeIdleConnections();
      const closing = new Promise<void>(resolve => server.close(() => resolve()));
      // Активным запросам даём несколько секунд, потом обрываем: завершение не должно зависать из-за одного медленного клиента
      const forced = setTimeout(() => server.closeAllConnections(), 5000);
      await closing;
      clearTimeout(forced);
      clearTimeout(wsForced);
      transfers.cancelAll(); // недокопированное при остановке панели убирается, оригиналы остаются
      jobs.cancelAll();
      await manager.stopAll(); // приложения не должны «осиротеть» после остановки панели
      await notifier.flush();
      logs.close();
      audit(null, 'shutdown', '');
      db.close();
    },
  };
}
