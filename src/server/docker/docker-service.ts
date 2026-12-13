// Docker: список контейнеров, запуск/остановка/перезапуск и просмотр журнала — через командную строку «docker».
//
// Безопасность: панель НЕ принимает произвольные аргументы. Разрешены только четыре действия над контейнером, имя контейнера
// проверяется строгим шаблоном (не может начинаться с «-», поэтому его нельзя выдать за параметр команды), а команда запускается
// без оболочки (execFile). Создание контейнеров, удаление и «docker exec» намеренно не предусмотрены: это равносильно
// полному доступу к компьютеру. Само право «Управление Docker» помечено как опасное.

import { execFile } from 'node:child_process';
import { UserError } from '../common/errors.ts';

export type DockerRunner = (args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;

export const defaultDockerRunner: DockerRunner = (args, timeoutMs) => new Promise((resolve, reject) => {
  execFile('docker', args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) { const wrapped = error as NodeJS.ErrnoException & { stderr?: string }; wrapped.stderr = String(stderr); reject(wrapped); } else resolve({ stdout: String(stdout), stderr: String(stderr) });
  });
});

export const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export const DOCKER_ACTIONS = ['start', 'stop', 'restart', 'kill'] as const;
export type DockerAction = (typeof DOCKER_ACTIONS)[number];

export interface ContainerInfo { id: string; name: string; image: string; state: string; status: string; ports: string; createdAt: string; cpu?: string; memory?: string }

export class DockerService {
  private run: DockerRunner;
  constructor(runner: DockerRunner = defaultDockerRunner) { this.run = runner; }

  private async docker(args: string[], timeoutMs = 15_000) {
    try { return await this.run(args, timeoutMs); } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stderr?: string };
      if (failure.code === 'ENOENT') throw new UserError('Docker не установлен или не найден в PATH', 503, 'docker_missing');
      const detail = (failure.stderr || failure.message || '').trim().split('\n')[0].slice(0, 300);
      if (/permission denied|Cannot connect to the Docker daemon|error during connect|Is the docker daemon running/i.test(detail)) throw new UserError(`Нет связи с Docker: ${detail}`, 503, 'docker_unavailable');
      throw new UserError(`Docker ответил ошибкой: ${detail || 'без подробностей'}`, 502, 'docker_error');
    }
  }

  async status(): Promise<{ available: boolean; version?: string; error?: string }> {
    try { return { available: true, version: (await this.docker(['version', '--format', '{{.Server.Version}}'], 6000)).stdout.trim() }; } catch (error) { return { available: false, error: (error as Error).message }; }
  }

  async list(): Promise<ContainerInfo[]> {
    const { stdout } = await this.docker(['ps', '-a', '--no-trunc', '--format', '{{json .}}']);
    const containers: ContainerInfo[] = [];
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        containers.push({ id: String(item.ID).slice(0, 12), name: String(item.Names), image: String(item.Image), state: String(item.State), status: String(item.Status), ports: String(item.Ports ?? ''), createdAt: String(item.CreatedAt ?? '') });
      } catch { /* строка не в формате JSON — пропускаем */ }
    }
    // Нагрузка только запущенных; сбой статистики не мешает списку
    try {
      const stats = await this.docker(['stats', '--no-stream', '--format', '{{json .}}'], 20_000);
      for (const line of stats.stdout.split('\n')) {
        if (!line.trim()) continue;
        try { const item = JSON.parse(line); const found = containers.find(container => container.id === String(item.ID).slice(0, 12) || container.name === item.Name); if (found) { found.cpu = String(item.CPUPerc); found.memory = String(item.MemUsage); } } catch { /* пропуск */ }
      }
    } catch { /* без статистики */ }
    return containers;
  }

  private checked(name: unknown): string {
    if (typeof name !== 'string' || !CONTAINER_NAME.test(name)) throw new UserError('Недопустимое имя контейнера', 400, 'invalid_name');
    return name;
  }

  async act(name: unknown, action: unknown): Promise<void> {
    const container = this.checked(name);
    if (!(DOCKER_ACTIONS as readonly string[]).includes(action as string)) throw new UserError(`Действие: допустимо ${DOCKER_ACTIONS.join(', ')}`, 400, 'invalid_request');
    await this.docker([action as string, container], 60_000);
  }

  async logs(name: unknown, tail = 200): Promise<string> {
    const container = this.checked(name);
    const lines = Math.min(2000, Math.max(1, Math.floor(tail) || 200));
    const { stdout, stderr } = await this.docker(['logs', '--tail', String(lines), '--timestamps', container], 20_000);
    return (stdout + stderr).slice(-400_000); // docker пишет stderr контейнера в stderr команды — склеиваем оба потока
  }
}
