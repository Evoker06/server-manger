// Запуск, остановка и перезапуск приложений; консоль; автоперезапуск после сбоя.
//
// Приложение запускается командой в оболочке (shell: true) — это нужно, чтобы работали start.bat, «java -jar …», «npm start».
// Поэтому право создавать и менять приложения считается опасным (⚠): кто его имеет, тот может выполнять команды от имени пользователя,
// под которым работает панель. Рекомендуется запускать панель от отдельного пользователя без лишних прав.
//
// Менеджер ничего не знает про HTTP и базу: он получает описание приложения и ищет свежую версию через findApp
// (нужно при автоперезапуске, чтобы изменённые настройки подхватывались).

import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { UserError } from '../common/errors.ts';
import { parseEnv, type AppRecord, type AppStatus } from './app-types.ts';
import type { LogStore, LogStream } from './log-store.ts';
import { listProcesses, pidExists, windowsCtrlC, type ProcessInfo, type ProcessLister } from './process-table.ts';
import { findTree, isMeaningful, type Member, type RunRecord, type RunRegistry } from './process-tracker.ts';

export interface OutputEvent { appId: number; stream: LogStream; data: string; time: number }
export interface ExitEvent { appId: number; appName: string; code: number | null; signal: string | null; /** true — остановил пользователь, false — приложение завершилось само */ expected: boolean }

export interface ProcessManagerOptions {
  logs: LogStore;
  findApp: (id: number) => AppRecord | undefined;
  platform?: string;
  /** Сколько ждать мягкой остановки, потом процесс завершается принудительно. */
  stopTimeoutMs?: number;
  /** Если приложение проработало так долго без сбоев, счётчик автоперезапусков обнуляется. */
  stableAfterMs?: number;
  historyLimit?: number;
  spawnFn?: typeof spawn;
  /** Где запоминать запущенные процессы, чтобы найти их после перезапуска панели. Без него отслеживание выключено. */
  registry?: RunRegistry;
  listProcesses?: ProcessLister;
  /** Проверка перед запуском: не работает ли приложение уже без ведома панели. Возвращает причину отказа. */
  preflight?: (app: AppRecord) => string | null;
  /** Как часто проверять процессы, найденные после перезапуска. */
  tickMs?: number;
  warn?: (message: string) => void;
}

interface RunState {
  /** null — процесс запущен прежним экземпляром панели: ни вывода, ни ввода у нас нет. */
  child: ChildProcess | null;
  rootPid: number;
  members: Member[];
  /** Для найденного сервера Minecraft: откуда дальше читать logs/latest.log. */
  logOffset?: number;
  app: AppRecord;
  startedAt: number;
  manualStop: boolean;
  killTimer?: NodeJS.Timeout;
  stableTimer?: NodeJS.Timeout;
}

export function isPortFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, '0.0.0.0');
  });
}

export class ProcessManager extends EventEmitter {
  private states = new Map<number, RunState>();
  private starting = new Set<number>();
  private restartCounts = new Map<number, number>();
  private pendingRestarts = new Map<number, NodeJS.Timeout>();
  private opts: Required<Omit<ProcessManagerOptions, 'logs' | 'findApp' | 'registry'>> & Pick<ProcessManagerOptions, 'logs' | 'findApp' | 'registry'>;
  private recovering: Promise<unknown> | null = null;
  private refreshing: Promise<void> | null = null;
  private ticker: NodeJS.Timeout | null = null;
  private ticks = 0;

  constructor(options: ProcessManagerOptions) {
    super();
    this.opts = {
      platform: process.platform, stopTimeoutMs: 60_000, stableAfterMs: 30_000, historyLimit: 2000, spawnFn: spawn,
      listProcesses, preflight: () => null, tickMs: 1500, warn: () => {}, ...options,
    };
  }

  isRunning(appId: number): boolean { return this.states.has(appId); }

  status(appId: number): AppStatus {
    const state = this.states.get(appId);
    const pid = state ? state.child?.pid ?? state.members.find(member => !/^(conhost|cmd|sh)(\.exe)?$/i.test(member.name))?.pid ?? state.members[0]?.pid ?? state.rootPid : null;
    return { running: !!state, pid, uptimeMs: state ? Date.now() - state.startedAt : 0, restarts: this.restartCounts.get(appId) ?? 0, ...(state && !state.child ? { adopted: true } : {}) };
  }

  /** Последние строки консоли (для окна консоли после открытия страницы). Берутся из журнала, поэтому есть и у остановленного приложения. */
  history(appId: number): OutputEvent[] {
    return this.opts.logs.recent(appId).events.slice(-this.opts.historyLimit).map(({ stream, data, time }) => ({ appId, stream, data, time }));
  }

  private output(appId: number, stream: LogStream, data: string): void {
    const event: OutputEvent = { appId, stream, data, time: Date.now() };
    this.opts.logs.write(appId, stream, data);
    this.emit('output', event);
  }

  async start(app: AppRecord): Promise<{ pid: number }> {
    if (this.recovering) await this.recovering; // сразу после старта панели сначала выясняется, что уже работает
    // starting защищает от двух одновременных нажатий «Запустить»: порт проверяется асинхронно, и без защиты запустились бы два процесса
    if (this.states.has(app.id) || this.starting.has(app.id)) throw new UserError('Приложение уже запущено', 409, 'already_running');
    this.starting.add(app.id);
    try {
      this.cancelRestart(app.id);
      await this.checkRecorded(app);
      const reason = this.opts.preflight(app);
      if (reason) throw new UserError(reason, 409, 'already_running_outside');
      if (app.port && !(await isPortFree(app.port))) throw new UserError(`Порт ${app.port} уже занят другим процессом`, 409, 'port_busy');
      return this.launch(app);
    } finally {
      this.starting.delete(app.id);
    }
  }

  private launch(app: AppRecord): { pid: number } {
    const cwd = path.resolve(app.working_dir);
    let isDirectory = false;
    try { isDirectory = fs.statSync(cwd).isDirectory(); } catch { /* нет папки */ }
    if (!isDirectory) {
      const drive = this.opts.platform === 'win32' && !fs.existsSync(path.parse(cwd).root) ? ` (диск ${path.parse(cwd).root} недоступен)` : '';
      throw new UserError(`Рабочая папка не найдена: ${cwd}${drive}`, 409, 'working_dir_missing');
    }

    const env: NodeJS.ProcessEnv = { ...process.env, ...parseEnv(app.env_json) };
    if (app.runtime_path) {
      let stats: fs.Stats;
      try { stats = fs.statSync(app.runtime_path); } catch { throw new UserError(`Среда выполнения не найдена: ${app.runtime_path}`, 409, 'runtime_missing'); }
      // Папка со средой (например, Java) ставится в начало PATH: команда «java» будет находить именно её
      const runtimeDir = stats.isDirectory() ? app.runtime_path : path.dirname(app.runtime_path);
      const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
      env[pathKey] = runtimeDir + path.delimiter + (env[pathKey] ?? '');
    }

    const child = this.opts.spawnFn(app.command, {
      cwd, shell: true, windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'],
      detached: this.opts.platform !== 'win32', // собственная группа процессов: так можно остановить приложение вместе с потомками
    });
    if (!child.pid) throw new UserError('Не удалось запустить процесс', 500, 'spawn_failed');

    const state: RunState = { child, rootPid: child.pid, members: [], app, startedAt: Date.now(), manualStop: false };
    this.states.set(app.id, state);
    this.remember(state);
    if (this.opts.registry) for (const delay of [1500, 8000]) setTimeout(() => { if (this.states.get(app.id) === state) void this.refresh(); }, delay).unref();
    this.startTicker();
    this.output(app.id, 'system', `[Server Manager] Запуск PID ${child.pid}\n`);

    child.stdout!.on('data', chunk => this.output(app.id, 'stdout', chunk.toString('utf8')));
    child.stderr!.on('data', chunk => this.output(app.id, 'stderr', chunk.toString('utf8')));
    child.on('error', error => this.output(app.id, 'stderr', `[process error] ${error.message}\n`));
    child.stdin!.on('error', () => { /* процесс закрыл ввод — не ошибка панели */ });
    state.stableTimer = setTimeout(() => this.restartCounts.set(app.id, 0), this.opts.stableAfterMs);
    state.stableTimer.unref();

    child.on('close', (code, signal) => this.onClosed(state, code, signal));
    this.emit('start', { appId: app.id, appName: app.name, pid: child.pid });
    return { pid: child.pid };
  }

  /* ---------- процессы, пережившие панель ---------- */

  private remember(state: RunState): void {
    try { this.opts.registry?.save({ appId: state.app.id, rootPid: state.rootPid, startedAt: state.startedAt, members: state.members }); }
    catch (error) { this.opts.warn(`Не удалось запомнить процесс «${state.app.name}»: ${(error as Error).message}`); }
  }

  private forget(appId: number): void {
    try { this.opts.registry?.remove(appId); } catch { /* база уже закрыта */ }
  }

  /** Какие процессы из записи ещё работают. Если список процессов получить нельзя, проверяются только номера. */
  private async survivors(record: RunRecord): Promise<Member[]> {
    try {
      const tree = findTree(record, await this.opts.listProcesses());
      return isMeaningful(tree) ? tree.map(({ pid, startedMs, name }: ProcessInfo) => ({ pid, startedMs, name })) : [];
    } catch (error) {
      this.opts.warn(`Не удалось получить список процессов: ${(error as Error).message}`);
      return record.members.filter(member => isMeaningful([member]) && pidExists(member.pid));
    }
  }

  /** Вызывается один раз при запуске панели: находит приложения, которые продолжают работать. */
  recover(): Promise<AppRecord[]> {
    const work = (async () => {
      const found: AppRecord[] = [];
      for (const record of this.opts.registry?.all() ?? []) {
        const app = this.opts.findApp(record.appId);
        const members = app ? await this.survivors(record) : [];
        if (app && members.length) { this.adopt(app, record, members); found.push(app); } else this.forget(record.appId);
      }
      return found;
    })();
    this.recovering = work.catch(error => this.opts.warn(`Проверка запущенных приложений не удалась: ${(error as Error).message}`)).finally(() => { this.recovering = null; });
    return work;
  }

  private async checkRecorded(app: AppRecord): Promise<void> {
    const record = this.opts.registry?.get(app.id);
    if (!record) return;
    const members = await this.survivors(record);
    if (!members.length) { this.forget(app.id); return; }
    this.adopt(app, record, members);
    throw new UserError('Приложение уже работает (запущено до перезапуска панели)', 409, 'already_running');
  }

  private adopt(app: AppRecord, record: RunRecord, members: Member[]): void {
    const state: RunState = { child: null, rootPid: record.rootPid, members, app, startedAt: record.startedAt, manualStop: false };
    try { state.logOffset = fs.statSync(path.join(app.working_dir, 'logs', 'latest.log')).size; } catch { /* не Minecraft */ }
    this.states.set(app.id, state);
    this.remember(state);
    this.output(app.id, 'system', `[Server Manager] Приложение уже работает: оно было запущено до перезапуска панели. Второй раз оно не запускается. Команды из консоли недоступны, пока приложение не перезапущено.${state.logOffset === undefined ? ' Новый вывод тоже не виден.' : ' Выше - строки из logs/latest.log.'}\n`);
    this.emit('adopt', { appId: app.id, appName: app.name });
    this.startTicker();
  }

  private startTicker(): void {
    if (this.ticker || !this.opts.registry) return;
    this.ticker = setInterval(() => this.tick(), this.opts.tickMs);
    this.ticker.unref();
  }

  private tick(): void {
    this.ticks++;
    if (!this.states.size) { clearInterval(this.ticker!); this.ticker = null; return; }
    let refresh = this.ticks % 40 === 0; // полная проверка примерно раз в минуту (на Windows это запуск PowerShell)
    for (const [appId, state] of this.states) {
      if (state.child) continue;
      this.readServerLog(appId, state);
      // быстрая проверка по номерам; если никого не осталось — сверяемся с полным списком
      if (!state.members.some(member => isMeaningful([member]) && pidExists(member.pid)) || (state.manualStop && this.ticks % 2 === 0)) refresh = true;
    }
    if (refresh) void this.refresh();
  }

  private refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      const current = [...this.states.values()];
      const table = await this.opts.listProcesses();
      for (const state of current) {
        if (this.states.get(state.app.id) !== state) continue; // пока получали список, приложение завершилось
        const tree = findTree({ appId: state.app.id, rootPid: state.rootPid, startedAt: state.startedAt, members: state.members }, table);
        state.members = tree.map(({ pid, startedMs, name }) => ({ pid, startedMs, name }));
        if (!state.child && !isMeaningful(tree)) { this.readServerLog(state.app.id, state); this.onClosed(state, null, null); } else this.remember(state);
      }
    })().catch(error => this.opts.warn(`Не удалось проверить процессы: ${(error as Error).message}`)).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  private readServerLog(appId: number, state: RunState): void {
    if (state.logOffset === undefined) return;
    try {
      const file = path.join(state.app.working_dir, 'logs', 'latest.log');
      const size = fs.statSync(file).size;
      if (size < state.logOffset) state.logOffset = 0; // начат новый файл
      if (size === state.logOffset) return;
      const buffer = Buffer.alloc(Math.min(size - state.logOffset, 64 * 1024));
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, buffer, 0, buffer.length, state.logOffset); } finally { fs.closeSync(fd); }
      const end = buffer.lastIndexOf(10) + 1; // только целые строки
      if (!end) return;
      state.logOffset += end;
      this.output(appId, 'stdout', buffer.toString('utf8', 0, end));
    } catch { /* файл временно недоступен */ }
  }

  /** Остановка найденного процесса: консоли у нас нет, поэтому мягко — сигналом (Linux) или Ctrl+C (Windows). */
  private async stopAdopted(state: RunState, force: boolean): Promise<void> {
    await this.refresh(); // перед завершением убеждаемся, что номера всё ещё принадлежат приложению
    if (this.states.get(state.app.id) !== state) return;
    const targets = state.members.filter(member => isMeaningful([member]));
    if (this.opts.platform === 'win32') {
      if (!force) {
        const main = targets.find(member => !/^cmd(\.exe)?$/i.test(member.name)) ?? targets[0];
        if (main) await windowsCtrlC(main.pid).catch(error => this.opts.warn(`Не удалось отправить Ctrl+C: ${(error as Error).message}`));
        return;
      }
      for (const member of targets) this.opts.spawnFn('taskkill', ['/F', '/T', '/PID', String(member.pid)], { windowsHide: true, stdio: 'ignore' }).on('error', () => { /* taskkill недоступен */ });
      return;
    }
    for (const member of targets) { try { process.kill(member.pid, force ? 'SIGKILL' : 'SIGTERM'); } catch { /* уже завершён */ } }
  }

  private onClosed(state: RunState, code: number | null, signal: NodeJS.Signals | null): void {
    const { app } = state;
    clearTimeout(state.stableTimer);
    clearTimeout(state.killTimer);
    this.output(app.id, 'system', state.child ? `[Server Manager] Процесс завершён с кодом ${code ?? signal}\n` : '[Server Manager] Приложение завершилось\n');
    this.states.delete(app.id);
    this.forget(app.id);
    this.emit('exit', { appId: app.id, appName: app.name, code, signal, expected: state.manualStop } satisfies ExitEvent);
    if (state.manualStop) return;

    // Сбой: приложение завершилось само. Автоперезапуск использует СВЕЖИЕ настройки из базы, а не копию на момент запуска.
    const fresh = this.opts.findApp(app.id);
    if (!fresh || !fresh.auto_restart) return;
    const attempts = this.restartCounts.get(app.id) ?? 0;
    if (attempts >= fresh.max_restarts) {
      this.output(app.id, 'system', `[Server Manager] Достигнут предел автоперезапусков (${fresh.max_restarts}), приложение остановлено\n`);
      return;
    }
    this.restartCounts.set(app.id, attempts + 1);
    this.output(app.id, 'system', `[Server Manager] Автоперезапуск ${attempts + 1}/${fresh.max_restarts} через ${fresh.restart_delay} сек.\n`);
    const timer = setTimeout(() => {
      this.pendingRestarts.delete(app.id);
      const current = this.opts.findApp(app.id);
      if (!current || this.states.has(app.id)) return;
      try { this.launch(current); } catch (error) { this.output(app.id, 'system', `[Server Manager] Автоперезапуск не удался: ${(error as Error).message}\n`); }
    }, Math.max(0, fresh.restart_delay) * 1000);
    timer.unref();
    this.pendingRestarts.set(app.id, timer);
  }

  private cancelRestart(appId: number): void {
    const timer = this.pendingRestarts.get(appId);
    if (timer) { clearTimeout(timer); this.pendingRestarts.delete(appId); }
  }

  /** Останавливает приложение. force = true — немедленно, без ожидания. Возвращает false, если оно не было запущено. */
  stop(appId: number, force = false): boolean {
    this.cancelRestart(appId); // остановка пользователем отменяет запланированный автоперезапуск
    this.restartCounts.set(appId, 0);
    const state = this.states.get(appId);
    if (!state) return false;
    state.manualStop = true;

    if (!force) {
      // Если приложение не завершилось само за отведённое время — добиваем принудительно
      clearTimeout(state.killTimer);
      state.killTimer = setTimeout(() => {
        if (this.states.get(appId) === state) {
          this.output(appId, 'system', '[Server Manager] Процесс не завершился вовремя — принудительное завершение\n');
          this.stop(appId, true);
        }
      }, this.opts.stopTimeoutMs);
      state.killTimer.unref();

      // «signal» (так подписано в настройках) — не команда оболочки, а просьба остановить мягким сигналом, как при пустом значении
      const stopCommand = state.app.stop_command.trim().toLowerCase() === 'signal' ? '' : state.app.stop_command;
      if (stopCommand.startsWith('stdin:') && state.child) { // например «stdin:stop» — отправить команду в консоль (так корректно останавливается Minecraft)
        try { state.child!.stdin!.write(stopCommand.slice(6) + '\n'); } catch (error) { this.output(appId, 'stderr', `[stop stdin error] ${(error as Error).message}\n`); }
        return true;
      }
      if (stopCommand && !stopCommand.startsWith('stdin:')) {
        const helper = this.opts.spawnFn(stopCommand, { cwd: state.app.working_dir, shell: true, windowsHide: true, stdio: 'ignore' });
        helper.on('error', error => this.output(appId, 'stderr', `[stop_command error] ${error.message}\n`));
        return true;
      }
    }
    this.signal(state, force);
    return true;
  }

  private signal(state: RunState, force: boolean): void {
    if (!state.child) { void this.stopAdopted(state, force); return; }
    const pid = state.child.pid as number;
    if (this.opts.platform === 'win32') {
      // /T — вместе с дочерними процессами, /F — принудительно (консольные программы мягкую остановку Windows не принимают)
      this.opts.spawnFn('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' }).on('error', () => { /* taskkill недоступен */ });
      return;
    }
    const name = force ? 'SIGKILL' : 'SIGTERM';
    try { process.kill(-pid, name); } catch { try { state.child.kill(name); } catch { /* уже завершён */ } } // минус перед pid — вся группа процессов
  }

  waitForExit(appId: number, timeoutMs: number): Promise<boolean> {
    if (!this.states.has(appId)) return Promise.resolve(true);
    return new Promise(resolve => {
      const onExit = (event: ExitEvent) => { if (event.appId === appId) { clearTimeout(timer); this.off('exit', onExit); resolve(true); } };
      const timer = setTimeout(() => { this.off('exit', onExit); resolve(false); }, timeoutMs);
      this.on('exit', onExit);
    });
  }

  async restart(app: AppRecord): Promise<{ pid: number }> {
    if (this.states.has(app.id)) {
      this.stop(app.id);
      if (!(await this.waitForExit(app.id, this.opts.stopTimeoutMs + 2000))) {
        this.stop(app.id, true);
        await this.waitForExit(app.id, 3000);
      }
    }
    return this.start(app);
  }

  /** Отправляет строку в консоль приложения (его стандартный ввод). */
  sendCommand(appId: number, command: string): void {
    const state = this.states.get(appId);
    if (state && !state.child) throw new UserError('Приложение запущено до перезапуска панели — отправить ему команду нельзя. Нажмите «Перезапустить», и консоль снова заработает.', 409, 'adopted_no_console');
    if (!state || !state.child?.stdin?.writable) throw new UserError('Приложение не запущено или не принимает команды', 409, 'not_running');
    state.child.stdin.write(command + '\n');
  }

  /** При остановке панели: завершает все приложения и ждёт, пока они закроются. */
  async stopAll(timeoutMs = 5000): Promise<void> {
    // Найденные после перезапуска процессы не трогаем: мягко остановить их при выходе панели не получится,
    // а в базе они записаны — при следующем запуске панель снова их увидит.
    if (this.ticker) { clearInterval(this.ticker); this.ticker = null; }
    const ids = [...this.states].filter(([, state]) => state.child).map(([id]) => id);
    for (const id of ids) this.stop(id, true);
    await Promise.all(ids.map(id => this.waitForExit(id, timeoutMs)));
    for (const timer of this.pendingRestarts.values()) clearTimeout(timer);
    this.pendingRestarts.clear();
  }
}
