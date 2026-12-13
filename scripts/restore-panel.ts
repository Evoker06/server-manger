// Восстановление самой панели (база данных и config.json) из копии, созданной панелью.
//   npm run restore-panel                       — показать список копий
//   npm run restore-panel -- panel-20261201-040000   — восстановить из указанной копии
// ПАНЕЛЬ ДОЛЖНА БЫТЬ ОСТАНОВЛЕНА: у работающей панели база открыта, и подмена файла под ней приведёт к порче данных.
// Перед заменой текущие файлы сохраняются в data/before-restore-<время>/ — восстановление можно откатить.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, preparePaths } from '../src/server/config/config-store.ts';

const root = process.cwd();
const config = loadConfig(path.join(root, 'config.json')).config;
const paths = preparePaths(config, root);
const wanted = process.argv[2];

const copies = fs.existsSync(paths.panelBackupDir) ? fs.readdirSync(paths.panelBackupDir).filter(name => /^panel-\d{8}-\d{6}$/.test(name)).sort().reverse() : [];
if (!wanted) {
  console.log(copies.length ? 'Доступные копии панели (новые сверху):\n' + copies.map(name => `  ${name}`).join('\n') + '\n\nВосстановить: npm run restore-panel -- <имя копии>' : `Копий панели нет (${paths.panelBackupDir}).`);
  process.exit(0);
}
if (!/^panel-\d{8}-\d{6}$/.test(wanted)) { console.error('Укажите имя копии из списка, например panel-20261201-040000'); process.exit(1); }
const source = path.join(paths.panelBackupDir, wanted);
if (!fs.existsSync(path.join(source, 'panel.db'))) { console.error(`В копии «${wanted}» нет panel.db — восстанавливать нечего.`); process.exit(1); }

// Работающая панель? Проверяем порт: если кто-то отвечает, отказываемся.
const host = config.server.host === '0.0.0.0' ? '127.0.0.1' : String(config.server.host);
try {
  const response = await fetch(`http://${host}:${config.server.port}/api/health`, { signal: AbortSignal.timeout(1500) });
  if (response.ok) { console.error('Панель сейчас работает. Остановите её и повторите команду.'); process.exit(1); }
} catch { /* не отвечает — панель остановлена */ }

const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const safety = path.join(paths.dataDir, `before-restore-${stamp}`);
fs.mkdirSync(safety, { recursive: true, mode: 0o700 });
const database = path.join(paths.dataDir, 'panel.db');
for (const file of [database, `${database}-wal`, `${database}-shm`, path.join(root, 'config.json')]) if (fs.existsSync(file)) fs.copyFileSync(file, path.join(safety, path.basename(file)));
for (const suffix of ['-wal', '-shm']) fs.rmSync(database + suffix, { force: true }); // «хвосты» старой базы не должны подмешаться к восстановленной
fs.copyFileSync(path.join(source, 'panel.db'), database);
if (fs.existsSync(path.join(source, 'config.json'))) fs.copyFileSync(path.join(source, 'config.json'), path.join(root, 'config.json'));
console.log(`Готово: панель восстановлена из «${wanted}».\nПрежние файлы сохранены в ${safety}\nЗапустите панель: npm start`);
