'use strict';
// Диагностика падения «Assertion failed: (env) != nullptr» в панели версии 1.x.
//
// Как пользоваться:
//   1. Скопируйте этот файл в папку СТАРОЙ панели (туда, где лежат package.json и node_modules).
//   2. В этой папке выполните:   node diagnose-legacy-crash.cjs
//   3. Пришлите файл diagnose-report.txt (скрипт сам создаёт его в этой папке в читаемой кодировке UTF-8).
// Не используйте «> файл» в PowerShell: он записывает UTF-16 с искажёнными русскими буквами.
// Скрипт не изменяет вашу базу данных и файлы панели; единственное, что он создаёт, — файл отчёта (проверки идут во временной папке).
//
// Каждая проверка запускается в ОТДЕЛЬНОМ процессе: если процесс аварийно завершился, мы видим, какая именно проверка это вызвала.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = process.cwd();
const report = [];
const line = (text = '') => { console.log(text); report.push(text); };

/* ---------- 1. Окружение ---------- */
line('=== 1. Окружение ===');
line(`Node.js: ${process.version}  (ABI ${process.versions.modules}, N-API ${process.versions.napi})`);
line(`Система: ${process.platform} ${process.arch}, ${os.release()}`);
line(`Папка: ${root}`);

let pkg = {};
try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch { line('package.json не найден — запустите скрипт в папке старой панели'); }
line(`Проект: ${pkg.name || '?'} ${pkg.version || ''}; engines.node = ${(pkg.engines || {}).node || 'не указано'}`);
if (fs.existsSync(path.join(root, 'src', 'server', 'main.ts')) || /^2\.0\.0-alpha/.test(pkg.version || '')) {
  line('');
  line('⚠ ЭТО ПАПКА НОВОЙ ПАНЕЛИ 2.0 (альфа), а не старой версии 1.x. Скрипт предназначен для старой панели (там, где лежат');
  line('  server.js и node_modules с better-sqlite3). В новой панели нативных модулей нет, поэтому проверять здесь нечего.');
}

/* ---------- 2. Версии ключевых пакетов ---------- */
line('\n=== 2. Установленные версии ===');
const versionOf = name => {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8')).version; } catch { return null; }
};
for (const name of ['better-sqlite3', 'bcryptjs', 'bcrypt', 'jsonwebtoken', 'ws', 'bufferutil', 'utf-8-validate', 'express', 'pidusage']) {
  const installed = versionOf(name);
  const wanted = (pkg.dependencies || {})[name];
  line(`${name.padEnd(16)} установлен: ${installed || '—'}${wanted ? `   (в package.json: ${wanted})` : ''}`);
}

if (!versionOf('better-sqlite3')) {
  line('');
  line('⚠ better-sqlite3 в этой папке НЕ установлен: либо это не папка старой панели, либо не выполнен npm install.');
  line('  Проверки ниже будут пропущены и ничего не докажут.');
}

/* ---------- 3. Все нативные модули в node_modules ---------- */
// Нативные модули — файлы *.node. Именно они могут вызвать такую аварию. Ищем их все, а не только известные.
line('\n=== 3. Нативные модули (*.node) ===');
const natives = [];
const walk = (dir, depth) => {
  if (depth > 7) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, depth + 1);
    else if (entry.name.endsWith('.node')) natives.push(full);
  }
};
walk(path.join(root, 'node_modules'), 0);
if (!natives.length) line('Нативных модулей не найдено.');
for (const file of natives) {
  const size = (fs.statSync(file).size / 1024).toFixed(0);
  line(`${path.relative(root, file)}  (${size} КБ, изменён ${fs.statSync(file).mtime.toISOString().slice(0, 10)})`);
}

/* ---------- 4. Проверки по шагам ---------- */
line('\n=== 4. Проверки (каждая в отдельном процессе) ===');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-diag-'));
const dbFile = path.join(tmp, 'test.db').replace(/\\/g, '/');

const steps = [
  ['A. better-sqlite3: загрузка и простой запрос в памяти',
    `const D=require('better-sqlite3');const d=new D(':memory:');console.log('результат:',d.prepare('select 1 as x').get().x);`],
  ['B. то же + явное d.close()',
    `const D=require('better-sqlite3');const d=new D(':memory:');d.prepare('select 1').get();d.close();console.log('закрыта');`],
  ['C. то же, но выход через process.exit(0) БЕЗ close()',
    `const D=require('better-sqlite3');const d=new D(':memory:');d.prepare('select 1').get();process.exit(0);`],
  ['D. файловая база, режим WAL, как в панели, естественное завершение',
    `const D=require('better-sqlite3');const d=new D('${dbFile}');d.pragma('journal_mode=WAL');d.exec('create table users(id integer primary key, username text unique, password_hash text)');d.prepare('insert into users(username,password_hash) values(?,?)').run('admin','x');console.log(d.prepare('select * from users where username=?').get('admin').username);`],
  ['E. bcryptjs: сравнение с НЕВЕРНЫМ паролем (чистый JavaScript)',
    `const b=require('bcryptjs');const h=b.hashSync('right',4);console.log('совпало:',b.compareSync('wrong',h));`],
  ['F. как вход с неверным паролем: запрос в базу + bcryptjs + process.exit(0)',
    `const D=require('better-sqlite3'),b=require('bcryptjs');const d=new D(':memory:');d.exec('create table users(id integer primary key, username text, password_hash text)');d.prepare('insert into users(username,password_hash) values(?,?)').run('admin',b.hashSync('right',4));const row=d.prepare('select * from users where username=?').get('admin');console.log('совпало:',b.compareSync('wrong',row.password_hash));process.exit(0);`],
  ['G. 100 открытий базы подряд без закрытия, естественное завершение',
    `const D=require('better-sqlite3');for(let i=0;i<100;i++){new D(':memory:').prepare('select 1').get();}console.log('готово');`],
  ['H. модуль ws: создание сервера WebSocket',
    `const W=require('ws');const s=new W.Server({noServer:true});console.log('ws ок');s.close();`],
];

let crashed = 0;
let passed = 0;
let skipped = 0;
for (const [title, code] of steps) {
  const result = spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8', timeout: 30000 });
  const text = `${result.stdout || ''}${result.stderr || ''}`.trim();
  const assertion = /Assertion failed/i.test(text);
  const missing = /Cannot find module/.test(text);
  let verdict;
  if (result.error && result.error.code === 'ETIMEDOUT') verdict = 'ЗАВИС (таймаут 30 с)';
  else if (assertion || result.signal) { verdict = `АВАРИЯ${result.signal ? ` (сигнал ${result.signal})` : ''}${assertion ? ' — «Assertion failed»' : ''}`; crashed++; }
  else if (missing) { verdict = 'пропущена: модуль не установлен'; skipped++; }
  else if (result.status !== 0) { verdict = `ошибка (код ${result.status})`; crashed++; }
  else { verdict = 'ок'; passed++; }
  line(`\n${title}\n  → ${verdict}`);
  if (verdict !== 'ок') line('  ' + text.split('\n').slice(0, 4).join('\n  ').slice(0, 500));
}
fs.rmSync(tmp, { recursive: true, force: true });

/* ---------- 5. Вывод ---------- */
line('\n=== 5. Что это значит ===');
if (passed === 0 && !crashed) {
  line('ПРОВЕРКИ НЕ ВЫПОЛНЯЛИСЬ: пропущено ' + skipped + ' из ' + steps.length + ' — в этой папке нет нужных модулей.');
  line('Вывода о том, исправны модули или нет, сделать нельзя. Запустите скрипт в папке СТАРОЙ панели (где есть server.js и');
  line('node_modules\\better-sqlite3) — именно в той версии, где вы видели аварию.');
} else if (!crashed) {
  line(`Выполнено проверок: ${passed}, пропущено: ${skipped}. Ни одна не привела к аварии. Значит, проверенные модули сами по себе исправны,`);
  line('а авария возникает в конкретной последовательности работы самой панели. Пришлите этот файл и ПОЛНЫЙ текст аварии из окна панели.');
} else {
  line('Есть аварийные проверки (см. выше). Если авария уже на шаге A/B/C — проблема в самом better-sqlite3 для вашей версии Node.js:');
  line('  1) попробуйте  npm rebuild better-sqlite3  или  npm install better-sqlite3@latest  (при наличии доступа в интернет);');
  line('  2) если не помогает — пришлите этот файл: в версии 2.0 better-sqlite3 не используется вообще.');
  line('Если авария только на шагах E/F — пришлите файл, причина в другом месте.');
}
line('\nЕсли все проверки «ок», а панель всё равно падает — воспроизведите аварию так:');
line('  1) откройте PowerShell в папке той версии панели, КОТОРАЯ ПАДАЕТ (это важно: не копии «стабильной»);');
line('  2) выполните  node server.js  и введите неверный пароль;');
line('  3) выделите ВЕСЬ текст окна от первой строки и пришлите его целиком (особенно строки после «Assertion failed», там бывает «Native stack trace»).');

// Отчёт в UTF-8 с BOM — «Блокнот» Windows откроет его без искажений
const reportFile = path.join(root, 'diagnose-report.txt');
fs.writeFileSync(reportFile, '\uFEFF' + report.join('\r\n') + '\r\n', 'utf8');
console.log(`\nОтчёт сохранён: ${reportFile}`);
