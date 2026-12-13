// Перенос данных старой версии (1.x) в новую установку:
//   node scripts/migrate-legacy.ts --from "E:\Server-Manager-v5"
// Запускается в папке НОВОЙ панели. Старая папка не изменяется.
import path from 'node:path';
import { migrateFromLegacy } from '../src/server/migration/legacy-migration.ts';

const args = process.argv.slice(2);
const index = args.indexOf('--from');
const from = index >= 0 ? args[index + 1] : undefined;
if (!from) {
  console.error('Укажите папку старой панели: node scripts/migrate-legacy.ts --from "путь\\к\\старой\\панели"');
  process.exit(2);
}

try {
  const report = migrateFromLegacy({ from, to: process.cwd() });
  console.log('Перенос выполнен. Старая папка не изменена.');
  console.log(`Копии исходных файлов: ${report.backupDir}`);
  for (const line of report.keptInPlace) console.log(`Данные остались на месте — ${line}`);
  if (report.import) {
    const counts = Object.entries(report.import.imported).map(([table, count]) => `${table}: ${count}`).join(', ');
    console.log(`Перенесено записей — ${counts}`);
    for (const line of report.import.skipped) console.log(`  пропущено: ${line}`);
  }
  for (const warning of report.warnings) console.log(`Внимание: ${warning}`);
  console.log(`Пользователи входят прежними паролями; пароль будет автоматически усилен при первом входе.`);
  console.log(`Папка запуска: ${path.resolve('.')}`);
} catch (error) {
  console.error('Перенос не выполнен:', (error as Error).message);
  process.exit(1);
}
