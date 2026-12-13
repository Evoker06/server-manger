// Обновление команд приложений, собранных конструктором запуска.
//
// Команда такого приложения хранится в базе готовой, но «источник истины» — его настройка (launch_json): команду всегда можно собрать заново.
// Когда в новой версии панели правила сборки меняются (например, Minecraft теперь запускается без окна), сохранённые команды остаются старыми,
// пока человек не откроет настройки и не нажмёт «Сохранить». Чтобы обновление работало само, при запуске панели такие команды пересобираются.
//
// Трогаются ТОЛЬКО приложения с сохранённой настройкой конструктора. Если команду правили вручную, настройка снимается (см. app-input.ts),
// поэтому чужие команды эта функция не меняет. Тип, команда остановки и среда выполнения остаются как были.

import type { AppRecord } from './app-types.ts';
import { buildLaunch, parseLaunch } from '../launch/presets.ts';

export interface CommandStore { list(): AppRecord[]; setCommand(id: number, command: string): void }

/** Возвращает приложения, у которых команда была обновлена. */
export function refreshGeneratedCommands(store: CommandStore, platform: string = process.platform): Array<{ id: number; name: string }> {
  const refreshed: Array<{ id: number; name: string }> = [];
  for (const app of store.list()) {
    const config = parseLaunch(app.launch_json);
    if (!config) continue;
    const built = buildLaunch(config, { platform, port: app.port });
    if (built.problems.length || !built.command || built.command === app.command) continue; // настройка неполная — команду не трогаем
    store.setCommand(app.id, built.command);
    refreshed.push({ id: app.id, name: app.name });
  }
  return refreshed;
}
