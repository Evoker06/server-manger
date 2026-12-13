// Проверка готовности к запуску:  node scripts/doctor.ts
// Ничего не изменяет и не создаёт — только сообщает, что в порядке, а что нет, и что делать.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { validateConfig, isLegacyConfig } from '../src/server/config/config-store.ts';

type Level = 'ok' | 'warn' | 'fail';
const icon: Record<Level, string> = { ok: '✔', warn: '⚠', fail: '✖' };
let failures = 0;
const report = (level: Level, text: string) => { if (level === 'fail') failures++; console.log(`${icon[level]} ${text}`); };

// 1. Версия Node.js. Встроенная база данных и запуск TypeScript требуют Node 22.18 или новее.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major > 22 || (major === 22 && minor >= 18)) report('ok', `Node.js ${process.versions.node}`);
else report('fail', `Node.js ${process.versions.node} слишком старый. Нужен 22.18 или новее (рекомендуется 24 LTS): https://nodejs.org`);

// 2. Встроенный SQLite (никаких нативных модулей собирать не нужно)
try {
  const { DatabaseSync } = await import('node:sqlite');
  new DatabaseSync(':memory:').close();
  report('ok', 'Встроенная база данных (node:sqlite) работает');
} catch (error) {
  report('fail', `Встроенная база данных недоступна: ${(error as Error).message}`);
}

// 2б. bcryptjs нужен только для входа СТАРЫМИ паролями после переноса с 1.x (чистый JavaScript, без сборки)
try {
  createRequire(import.meta.url).resolve('bcryptjs');
  report('ok', 'bcryptjs установлен (вход старыми паролями после переноса с 1.x будет работать)');
} catch {
  report('warn', 'bcryptjs не установлен. Он нужен только если вы переносите пользователей из версии 1.x: выполните npm install. Для новой установки без переноса — не нужен.');
}

// 3. Настройки
const configFile = path.resolve('config.json');
let port = 80;
if (!fs.existsSync(configFile)) {
  report('warn', 'config.json ещё нет — он будет создан при первом запуске (или командой: node scripts/config-init.ts)');
} else {
  try {
    const raw = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));
    if (isLegacyConfig(raw)) {
      report('warn', 'config.json в старом формате (1.x) — при первом запуске он будет перенесён автоматически, исходный файл сохранится копией');
    } else {
      const result = validateConfig(raw);
      port = result.config.server.port;
      if (result.problems.length) result.problems.forEach(problem => report('fail', `config.json: ${problem}`));
      else report('ok', 'config.json корректен');
      result.warnings.forEach(warning => report('warn', warning));
    }
  } catch (error) {
    report('fail', `config.json повреждён: ${(error as Error).message}. Файл не будет изменён — исправьте его вручную.`);
  }
}

// 4. Старая база данных рядом?
if (fs.existsSync('server.db')) report('warn', 'Рядом найдена база версии 1.x (server.db). Чтобы перенести данные: node scripts/migrate-legacy.ts --from "<папка старой панели>"');

// 5. Порт свободен?
await new Promise<void>(resolve => {
  const probe = net.createServer();
  probe.once('error', (error: NodeJS.ErrnoException) => {
    report(error.code === 'EADDRINUSE' ? 'fail' : 'warn', error.code === 'EADDRINUSE'
      ? `Порт ${port} уже занят другой программой. Измените server.port в config.json или остановите ту программу.`
      : `Порт ${port}: ${error.code} (на Linux порты ниже 1024 требуют прав администратора)`);
    resolve();
  });
  probe.once('listening', () => { report('ok', `Порт ${port} свободен`); probe.close(() => resolve()); });
  probe.listen(port, '127.0.0.1');
});

console.log(failures ? `\nНайдено проблем: ${failures}. Исправьте их и запустите проверку снова.` : '\nВсё готово к запуску.');
process.exit(failures ? 1 : 0);
