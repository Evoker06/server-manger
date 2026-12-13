// Запись панели о правах «полиции»: кому панель выдала или забрала права CoreProtect (и что подтвердил LuckPerms).
//
// Зачем: LuckPerms по умолчанию хранит данные в базе H2, прочитать которую панель не может, поэтому по файлам статус «полиции» часто неизвестен.
// Панель знает, что она сама выдала или проверила, — это и показывается, пока файлы LuckPerms ничего не говорят. Файлы (yaml/json), если они есть,
// важнее записи: они отражают реальное состояние, в том числе после правок руками или командой в консоли.
// Если права изменили вне панели, кнопка «Проверить» спрашивает LuckPerms и обновляет запись.

import fs from 'node:fs';
import path from 'node:path';

export interface PoliceRecord { name: string; granted: boolean; at: string; by: string }
export interface Who { uuid?: string; name: string }
type Data = Record<string, Record<string, PoliceRecord>>;

const keyOf = {
  uuid: (uuid: string) => `uuid:${uuid.toLowerCase()}`,
  name: (name: string) => `name:${name.toLowerCase()}`,
};

export class PoliceStore {
  private file: string;
  constructor(dataDir: string) { this.file = path.join(dataDir, 'police.json'); }

  private load(): Data {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return data && typeof data === 'object' && !Array.isArray(data) ? data as Data : {};
    } catch { return {}; } // файла нет или он повреждён — записей нет; панель продолжает работать
  }

  private save(data: Data): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(temporary, this.file);
  }

  get(appId: number, who: Who): PoliceRecord | undefined {
    const records = this.load()[String(appId)];
    if (!records) return undefined;
    return (who.uuid ? records[keyOf.uuid(who.uuid)] : undefined) ?? records[keyOf.name(who.name)];
  }

  set(appId: number, who: Who, granted: boolean, by: string): void {
    const data = this.load();
    const records = data[String(appId)] ??= {};
    delete records[keyOf.name(who.name)];
    records[who.uuid ? keyOf.uuid(who.uuid) : keyOf.name(who.name)] = { name: who.name, granted, at: new Date().toISOString(), by };
    this.save(data);
  }

  /** Убирает запись об игроке (когда его профиль исчезает из панели). */
  forget(appId: number, who: Who): void {
    const data = this.load();
    const records = data[String(appId)];
    if (!records) return;
    const before = Object.keys(records).length;
    delete records[keyOf.name(who.name)];
    if (who.uuid) delete records[keyOf.uuid(who.uuid)];
    if (Object.keys(records).length === before) return;
    if (!Object.keys(records).length) delete data[String(appId)];
    this.save(data);
  }
}
