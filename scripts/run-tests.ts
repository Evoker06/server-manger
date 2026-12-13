// Запуск всех тестов с понятным отчётом:  npm run test:report
// Результат сохраняется в файл test-report.txt (UTF-8) — его можно просто отправить разработчику, не заботясь о кодировке консоли.
// У каждого теста есть предельное время (60 с): «зависший» тест будет показан как ошибка, а не заморозит весь прогон.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const startedAt = Date.now();
const child = spawn(process.execPath, ['--test', '--test-reporter=spec', '--test-timeout=60000', 'test/**/*.test.ts'], { stdio: ['ignore', 'pipe', 'pipe'] });

let output = '';
const collect = (chunk: Buffer) => { const text = chunk.toString('utf8'); output += text; process.stdout.write(text); };
child.stdout.on('data', collect);
child.stderr.on('data', collect);

// Если весь прогон не закончился за 10 минут — завершаем и сообщаем (иначе окно «зависает» без объяснений)
const watchdog = setTimeout(() => { output += '\n[run-tests] Прогон остановлен: превышено 10 минут.\n'; child.kill(); }, 10 * 60_000);

child.on('exit', code => {
  clearTimeout(watchdog);
  const find = (label: string) => new RegExp(`ℹ ${label} (\\d+)`).exec(output)?.[1] ?? '?';
  const failed = [...output.matchAll(/^\s*✖ (.+?) \(/gm)].map(match => match[1]);
  const summary = [
    '',
    '================ ИТОГ ================',
    `Node.js ${process.version}, ${process.platform} ${process.arch}, ${os.release()}`,
    `Тестов: ${find('tests')}, успешно: ${find('pass')}, с ошибкой: ${find('fail')}, пропущено: ${find('skipped')}`,
    `Время: ${((Date.now() - startedAt) / 1000).toFixed(1)} с, код завершения: ${code}`,
    ...(failed.length ? ['', 'Не прошли:', ...[...new Set(failed)].map(name => `  ✖ ${name}`)] : []),
    ...(find('tests') === '?' ? ['', 'ВНИМАНИЕ: итоговой строки от Node нет — прогон оборвался. Пришлите этот файл целиком.'] : []),
  ].join('\n');
  console.log(summary);
  const file = path.resolve('test-report.txt');
  fs.writeFileSync(file, '\uFEFF' + (output + summary).replace(/\r?\n/g, '\r\n') + '\r\n', 'utf8');
  console.log(`\nОтчёт сохранён: ${file}`);
  process.exit(code ?? 1);
});
