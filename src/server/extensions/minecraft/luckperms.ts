// Разговор с LuckPerms через консоль сервера: отправить команду и разобрать ответ.
//
// Панель только пишет команды в консоль сервера, ответа на них у неё нет — но весь вывод сервера проходит через ProcessManager (событие «output»).
// Поэтому после команды «lp user ник permission check право» можно подождать несколько строк вывода и понять, есть ли право.
// Разбор написан по английским сообщениям LuckPerms («has permission … set to true», «does not have … set»). Если сервер настроен на другой
// язык или формат ответа изменился, разбор вернёт «неизвестно» (null) — панель тогда не делает вывода и честно об этом говорит.

import type { EventEmitter } from 'node:events';
import type { OutputEvent } from '../../apps/process-manager.ts';

/** Убирает управляющие цвета ANSI, которыми консоль красит строки. */
export const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');

export interface CheckResult {
  /** true / false — LuckPerms ответил определённо; null — ответа нет или он не распознан. */
  value: boolean | null;
  /** Строка консоли, по которой принято решение. */
  line?: string;
  /** Строка с жалобой LuckPerms (например, «не найден игрок») — права выдать не удалось. */
  problem?: string;
}

const COMPLAINT = /unable to find|could not be found|couldn'?t find|cannot find|no such user|user .* not found|does not exist|unknown or incomplete|unknown command|a user .* could not/i;

export function parsePermissionCheck(text: string, node: string): CheckResult {
  const lines = stripAnsi(text).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const wanted = node.toLowerCase();
  let complaint: string | undefined;
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (lower.includes(wanted)) {
      if (/\bdoes not (have|inherit)\b/i.test(line)) return { value: false, line };
      const set = /\b(?:has|inherits) permission\b.*\bset to (true|false)\b/i.exec(line);
      if (set) return { value: set[1].toLowerCase() === 'true', line };
    }
    if (!complaint && COMPLAINT.test(line)) complaint = line;
  }
  return complaint ? { value: null, problem: complaint } : { value: null };
}

/**
 * Выполняет run() (она шлёт команду) и собирает вывод приложения, пока он идёт: до паузы quietMs после последней строки, но не дольше maxMs.
 * Если вывода нет совсем — ждёт maxMs и возвращает пустую строку.
 */
export function collectOutput(manager: EventEmitter, appId: number, run: () => void, options: { quietMs?: number; maxMs?: number } = {}): Promise<string> {
  const quietMs = options.quietMs ?? 400, maxMs = options.maxMs ?? 2500;
  return new Promise((resolve, reject) => {
    let text = '', quiet: NodeJS.Timeout | undefined, done = false;
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(quiet); clearTimeout(limit);
      manager.off('output', onOutput);
      if (error) reject(error); else resolve(text);
    };
    const onOutput = (event: OutputEvent) => {
      if (event.appId !== appId) return;
      text += event.data;
      clearTimeout(quiet);
      quiet = setTimeout(() => finish(), quietMs);
    };
    const limit = setTimeout(() => finish(), maxMs);
    manager.on('output', onOutput);
    try { run(); } catch (error) { finish(error); }
  });
}
