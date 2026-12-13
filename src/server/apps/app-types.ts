// Описание приложения в том виде, в котором оно хранится в базе.
export const APP_TYPES = ['auto', 'minecraft', 'node', 'python', 'java', 'dotnet', 'executable', 'script', 'docker'] as const;
export type AppType = (typeof APP_TYPES)[number];

export interface AppRecord {
  id: number;
  name: string;
  type: string;
  command: string;
  working_dir: string;
  runtime: string;
  runtime_path: string;
  stop_command: string;
  env_json: string;
  launch_json: string;
  depends_on: string;
  ready_delay: number;
  auto_start: number;
  auto_restart: number;
  restart_delay: number;
  max_restarts: number;
  port: number | null;
  /** 'ok' или 'missing' (рабочую папку удалили или диск отключён). */
  working_dir_state: string;
}

export interface AppStatus {
  running: boolean;
  pid: number | null;
  uptimeMs: number;
  /** Приложение запущено прежним экземпляром панели: консоль недоступна. */
  adopted?: boolean;
  restarts: number;
}

export function parseDependencies(json: string | null | undefined): number[] {
  try {
    const value = JSON.parse(json || '[]');
    return Array.isArray(value) ? value.filter((item): item is number => Number.isInteger(item)) : [];
  } catch { return []; } // повреждённое значение = «зависимостей нет»
}

export function parseEnv(json: string | null | undefined): Record<string, string> {
  try {
    const value = JSON.parse(json || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {}; // повреждённое значение = «переменных нет», а не отказ запускать приложение
  }
}
