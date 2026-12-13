// Запуск приложений с учётом зависимостей: «сначала база данных, потом сервер, потом бот».
//
// Правила:
//  - зависимости запускаются по цепочке, каждая — только если ещё не работает;
//  - после запуска зависимости выдерживается её «пауза после запуска» (ready_delay): за это время она успевает открыть порт;
//  - если зависимость завершилась во время паузы, запуск останавливается с понятной ошибкой, а зависящие приложения не стартуют;
//  - циклы («A нужно B, B нужно A») и несуществующие приложения отклоняются при сохранении настроек, а не при запуске.

import { UserError } from '../common/errors.ts';
import { parseDependencies, type AppRecord } from './app-types.ts';
import type { AppRepository } from './app-repository.ts';
import type { ProcessManager } from './process-manager.ts';

export interface StartReport { started: string[]; alreadyRunning: string[] }

export class AppOrchestrator {
  private manager: ProcessManager;
  private repo: AppRepository;
  private sleep: (ms: number) => Promise<void>;

  constructor(deps: { manager: ProcessManager; repo: AppRepository; sleep?: (ms: number) => Promise<void> }) {
    this.manager = deps.manager;
    this.repo = deps.repo;
    this.sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  /** Проверка списка зависимостей при сохранении. appId = null — приложение ещё создаётся. */
  validate(appId: number | null, ids: number[]): void {
    const unique = new Set(ids);
    if (unique.size !== ids.length) throw new UserError('В зависимостях одно приложение указано дважды', 400, 'invalid_request');
    for (const id of ids) {
      if (id === appId) throw new UserError('Приложение не может зависеть от самого себя', 400, 'invalid_dependencies');
      if (!this.repo.get(id)) throw new UserError(`Зависимость: приложение № ${id} не найдено`, 400, 'invalid_dependencies');
    }
    if (appId === null) return;
    // Цикл: если от какой-то зависимости (через цепочку) можно дойти до самого приложения
    const seen = new Set<number>();
    const walk = (id: number): boolean => {
      if (id === appId) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return parseDependencies(this.repo.get(id)?.depends_on).some(walk);
    };
    for (const id of ids) {
      if (walk(id)) throw new UserError(`Круговая зависимость: «${this.repo.get(id)?.name}» уже (прямо или через другие приложения) зависит от этого приложения`, 400, 'invalid_dependencies');
    }
  }

  /** Порядок запуска: самые глубокие зависимости первыми, само приложение последним. */
  plan(app: AppRecord): AppRecord[] {
    const order: AppRecord[] = [];
    const visiting = new Set<number>();
    const done = new Set<number>();
    const visit = (current: AppRecord) => {
      if (done.has(current.id)) return;
      if (visiting.has(current.id)) throw new UserError(`Круговая зависимость вокруг «${current.name}»`, 409, 'invalid_dependencies');
      visiting.add(current.id);
      for (const id of parseDependencies(current.depends_on)) {
        const dependency = this.repo.get(id);
        if (dependency) visit(dependency); // удалённая зависимость пропускается: приложение можно запустить и без неё
      }
      visiting.delete(current.id);
      done.add(current.id);
      order.push(current);
    };
    visit(app);
    return order;
  }

  /** Приложения, которые зависят от данного (прямо). Нужны, чтобы предупредить при остановке. */
  dependents(appId: number): AppRecord[] {
    return this.repo.list().filter(candidate => parseDependencies(candidate.depends_on).includes(appId));
  }

  async startWithDependencies(app: AppRecord): Promise<StartReport> {
    const report: StartReport = { started: [], alreadyRunning: [] };
    const order = this.plan(app);
    for (const current of order) {
      if (this.manager.isRunning(current.id)) {
        // Уже работающая ЗАВИСИМОСТЬ — это нормально, её не трогаем. Но если уже работает само запускаемое приложение, это ошибка, как и раньше.
        if (current.id === app.id) await this.manager.start(current); // менеджер сам ответит «уже запущено» (409)
        report.alreadyRunning.push(current.name);
        continue;
      }
      try {
        await this.manager.start(current);
      } catch (error) {
        if (current.id !== app.id && error instanceof UserError) throw new UserError(`Не удалось запустить зависимость «${current.name}»: ${error.message}`, error.status, error.code);
        throw error;
      }
      report.started.push(current.name);
      if (current.id !== app.id && current.ready_delay > 0) {
        await this.sleep(current.ready_delay * 1000);
        if (!this.manager.isRunning(current.id)) throw new UserError(`Зависимость «${current.name}» завершилась сразу после запуска — «${app.name}» не запущено. Смотрите консоль «${current.name}».`, 409, 'dependency_failed');
      }
    }
    return report;
  }
}
