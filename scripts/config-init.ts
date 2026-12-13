// Создаёт или дополняет config.json и проверяет его.
//   node scripts/config-init.ts                 — создать полный config.json (если его нет) и проверить
//   node scripts/config-init.ts --file путь     — работать с другим файлом
//   node scripts/config-init.ts --reference     — вывести справочник всех параметров в формате Markdown
import path from 'node:path';
import { loadConfig } from '../src/server/config/config-store.ts';
import { renderConfigReference } from '../src/server/config/reference.ts';
import { ConfigError } from '../src/server/common/errors.ts';

const args = process.argv.slice(2);

if (args.includes('--reference')) {
  console.log(renderConfigReference());
  process.exit(0);
}

const fileIndex = args.indexOf('--file');
const file = path.resolve(fileIndex >= 0 ? args[fileIndex + 1] : 'config.json');

try {
  const result = loadConfig(file);
  const messages = {
    created: 'Создан полный config.json со всеми параметрами.',
    filled: 'В config.json добавлены недостающие параметры (ваши значения не изменены).',
    migrated: 'Настройки перенесены из старого формата в новый.',
    unchanged: 'config.json в порядке, изменений не требуется.',
  };
  console.log(`${messages[result.fileAction]}\n  ${file}`);
  for (const backup of result.backups) console.log(`  копия: ${backup}`);
  for (const warning of result.warnings) console.log(`Внимание: ${warning}`);
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
