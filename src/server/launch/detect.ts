// Конструктор запуска: смотрит в папку проекта и предлагает готовую команду запуска.
//
// Идея для новичка: указать папку — и получить «вот что здесь, вот чем это запускать». Поэтому модуль:
//  1. определяет вид проекта (Minecraft-сервер, Node.js, Python, Java, скрипт, исполняемый файл);
//  2. находит установленные среды (Java нескольких версий, Node.js, Python, виртуальное окружение внутри папки);
//  3. подбирает среду, подходящую проекту (для Minecraft — нужную версию Java: 26.x → Java 25, 1.21 → Java 21, 1.18–1.20.4 → 17 и т. д.);
//  4. предлагает объём памяти для Java по размеру оперативной памяти компьютера.
// Модуль только ПРЕДЛАГАЕТ: ничего не запускает и не создаёт. Решение — за пользователем.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserError } from '../common/errors.ts';
import { execFile } from 'node:child_process';
import { type ExecFn } from '../monitoring/system-monitor.ts';
import type { AppType } from '../apps/app-types.ts';
import { defaultMemoryMb, type LaunchConfig } from './presets.ts';

export interface RuntimeInfo { kind: 'java' | 'node' | 'python'; version: string; major: number; path: string; binDir: string; source: string }
export interface Candidate {
  label: string; type: AppType; command: string; stopCommand: string; runtime?: RuntimeInfo; runtimeProblem?: string; notes: string[];
  /** То же самое в виде пресета и значений полей — по нему интерфейс заполняет конструктор запуска. */
  launch?: LaunchConfig;
}
/** Файлы рабочей папки, сгруппированные по тому, что их можно запускать, — для подсказок в полях конструктора. */
export interface FileSets { jar: string[]; node: string[]; python: string[]; dotnet: string[]; program: string[] }
export interface ScanResult { dir: string; kind: AppType | 'unknown'; summary: string; candidates: Candidate[]; files: string[]; fileSets: FileSets; minecraftVersion?: string; javaRequired?: number; /** Имя файла, если указали файл, а не папку: рабочей папкой становится его папка. */ file?: string }

/**
 * Запуск программы с возвратом ВСЕГО её вывода (stdout + stderr). Нужен для «java -version»: Java пишет версию в stderr,
 * а обычный defaultExec возвращает только stdout — из-за этого Java на настоящем компьютере не находилась вообще.
 * Ошибкой считается только «программа не запустилась» (нет файла, таймаут): ненулевой код выхода — не ошибка.
 */
export const execCombined: ExecFn = (command, args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(command, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
    const failed = error && ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as { killed?: boolean }).killed);
    if (failed) reject(error); else resolve(`${stdout}${stderr}`);
  });
});

const EXE = process.platform === 'win32' ? '.exe' : '';
const MAX_ENTRIES = 500;

/* ---------- версия Java для версии Minecraft ---------- */

/** Какая Java нужна серверу Minecraft данной версии. */
export function javaForMinecraft(version: string): number {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (!match) return 21;
  const minor = Number(match[2]);
  const patch = Number(match[3] ?? 0);
  if (Number(match[1]) > 1) return 25; // версии нового формата (26.x и далее, например 26.3): нужна Java 25
  if (minor >= 21 || (minor === 20 && patch >= 5)) return 21;
  if (minor >= 18) return 17;
  if (minor === 17) return 16;
  return 8;
}

/** «Лучшая» из установленных Java для требуемой версии: точная, иначе ближайшая новее (старые Minecraft на новой Java часто не запускаются, поэтому «старее» не предлагаем). */
export function pickJava(runtimes: RuntimeInfo[], required: number): { runtime?: RuntimeInfo; problem?: string } {
  const java = runtimes.filter(item => item.kind === 'java').sort((a, b) => a.major - b.major);
  const exact = java.find(item => item.major === required);
  if (exact) return { runtime: exact };
  const newer = java.find(item => item.major > required);
  if (newer) return { runtime: newer, problem: `Нужна Java ${required}, найдена только более новая (${newer.major}) — сервер может не запуститься. Лучше установить Java ${required}.` };
  return { problem: `Нужна Java ${required}, но подходящей на этом компьютере не найдено. Установите Java ${required} (например, Eclipse Temurin) и повторите поиск.` };
}

/** Предлагаемый объём памяти для Java (в гигабайтах): половина оперативной памяти, от 1 до 8. */
export function suggestHeapGb(totalBytes = os.totalmem()): number {
  return Math.max(1, Math.min(8, Math.floor(totalBytes / 1024 ** 3 / 2)));
}

/* ---------- поиск установленных сред ---------- */

export function parseJavaVersion(output: string): { version: string; major: number } | null {
  const match = /version "([^"]+)"/.exec(output) ?? /openjdk (\d[\w.+-]*)/.exec(output);
  if (!match) return null;
  const version = match[1];
  const legacy = /^1\.(\d+)/.exec(version); // 1.8.0_392 → 8
  const major = legacy ? Number(legacy[1]) : Number(/^(\d+)/.exec(version)?.[1]);
  return Number.isFinite(major) ? { version, major } : null;
}

function listDirs(dir: string): string[] {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => path.join(dir, entry.name)); } catch { return []; }
}

export interface FindOptions {
  exec?: ExecFn; env?: NodeJS.ProcessEnv; platform?: string; extraJavaHomes?: string[];
  /** Папки, где искать установленные Java (по умолчанию — типичные для системы). Тесты передают пустой список, чтобы не зависеть от компьютера. */
  roots?: string[];
}

export async function findRuntimes(options: FindOptions = {}): Promise<RuntimeInfo[]> {
  const exec = options.exec ?? execCombined;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exe = platform === 'win32' ? '.exe' : '';
  const result: RuntimeInfo[] = [];

  // Java: JAVA_HOME, PATH и типичные места установки
  const homes = new Map<string, string>(); // каталог → откуда
  const addHome = (home: string | undefined, source: string) => { if (home) homes.set(path.resolve(home), homes.get(path.resolve(home)) ?? source); };
  addHome(env.JAVA_HOME, 'JAVA_HOME');
  for (const home of options.extraJavaHomes ?? []) addHome(home, 'указано вручную');
  const roots = options.roots ?? (platform === 'win32'
    ? ['Java', 'Eclipse Adoptium', 'Microsoft', 'Zulu', 'Amazon Corretto', 'BellSoft', 'Semeru', 'AdoptOpenJDK'].flatMap(name => [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432].filter(Boolean).map(base => path.join(base as string, name)))
    : platform === 'darwin' ? ['/Library/Java/JavaVirtualMachines'] : ['/usr/lib/jvm', '/usr/java', '/opt/java', '/opt/jdk', '/usr/local/java']);
  for (const root of roots) for (const home of listDirs(root)) addHome(platform === 'darwin' ? path.join(home, 'Contents', 'Home') : home, 'найдена в системе');
  for (const dir of (env.PATH ?? '').split(path.delimiter)) if (dir && fs.existsSync(path.join(dir, `java${exe}`))) addHome(path.dirname(dir), 'PATH');

  const seen = new Set<string>();
  for (const [home, source] of homes) {
    const binary = path.join(home, 'bin', `java${exe}`);
    let real: string;
    try { real = fs.realpathSync(binary); } catch { continue; }
    if (seen.has(real)) continue; // одна и та же Java, найденная двумя путями
    seen.add(real);
    try {
      const output = await exec(binary, ['-version'], 5000).catch((error: { stderr?: string }) => error?.stderr ?? '');
      const parsed = parseJavaVersion(output);
      if (parsed) result.push({ kind: 'java', ...parsed, path: binary, binDir: path.dirname(binary), source });
    } catch { /* не запускается — пропускаем */ }
  }

  // Node.js — тот, что запускает саму панель
  result.push({ kind: 'node', version: process.versions.node, major: Number(process.versions.node.split('.')[0]), path: process.execPath, binDir: path.dirname(process.execPath), source: 'Node.js панели' });

  // Python: python3 / python / py
  for (const name of platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
    try {
      const output = (await exec(name, ['--version'], 4000)).trim() || '';
      const match = /Python (\d+)\.(\d+)\.(\d+)/.exec(output);
      if (match) {
        const located = (await exec(platform === 'win32' ? 'where' : 'which', [name], 4000).catch(() => '')).split(/\r?\n/)[0]?.trim() || name;
        if (!result.some(item => item.kind === 'python' && item.version === `${match[1]}.${match[2]}.${match[3]}`)) result.push({ kind: 'python', version: `${match[1]}.${match[2]}.${match[3]}`, major: Number(match[1]), path: located, binDir: path.dirname(located), source: 'PATH' });
      }
    } catch { /* Python не установлен */ }
  }
  return result;
}

/* ---------- определение проекта ---------- */

const quote = (value: string): string => /[\s"&|<>^()]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;

function readJson(file: string): any { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

export const SERVER_JAR = /^(paper|spigot|purpur|folia|fabric|forge|neoforge|velocity|bungeecord|waterfall|minecraft_server|server|craftbukkit|bukkit|pufferfish|leaf|mohist|arclight)[-_.\w]*\.jar$/i;

/** Раскладывает файлы папки по видам запускаемого — для подсказок в полях конструктора («JAR-файл сервера», «Файл запуска»…). */
export function groupFiles(dir: string, files: string[]): FileSets {
  const byName = (a: string, b: string) => a.localeCompare(b, 'ru', { numeric: true });
  const hasConfig = (name: string) => files.some(other => other.toLowerCase() === name.replace(/\.dll$/i, '.runtimeconfig.json').toLowerCase());
  const isExecutable = (name: string) => { if (process.platform === 'win32' || /\.\w+$/.test(name)) return false; try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); return true; } catch { return false; } };
  return {
    jar: files.filter(name => /\.jar$/i.test(name) || /^run\.(bat|sh)$/i.test(name)).sort((a, b) => Number(SERVER_JAR.test(b)) - Number(SERVER_JAR.test(a)) || byName(a, b)),
    node: files.filter(name => /\.(js|mjs|cjs)$/i.test(name)).sort(byName),
    python: files.filter(name => /\.py$/i.test(name)).sort(byName),
    dotnet: files.filter(name => (/\.dll$/i.test(name) && hasConfig(name)) || /\.csproj$/i.test(name)).sort(byName),
    program: files.filter(name => /\.(exe|bat|cmd|ps1|sh)$/i.test(name) || isExecutable(name)).sort(byName),
  };
}

export async function scanFolder(dirInput: unknown, options: FindOptions & { runtimes?: RuntimeInfo[]; totalMemory?: number } = {}): Promise<ScanResult> {
  if (typeof dirInput !== 'string' || !dirInput.trim() || dirInput.includes('\0')) throw new UserError('Укажите путь к папке', 400, 'invalid_request');
  const dir = path.resolve(dirInput.trim());
  let entries: fs.Dirent[];
  try {
    if (!fs.statSync(dir).isDirectory()) throw new Error();
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch { throw new UserError(`Папка не найдена или недоступна: ${dir}`, 404, 'not_found'); }
  const names = entries.map(entry => entry.name);
  const files = names.filter(name => entries.find(entry => entry.name === name)?.isFile()).slice(0, MAX_ENTRIES);
  const has = (name: string) => names.some(item => item.toLowerCase() === name.toLowerCase());
  const runtimes = options.runtimes ?? await findRuntimes(options);
  const heap = suggestHeapGb(options.totalMemory);
  const memoryMb = defaultMemoryMb(options.totalMemory ?? os.totalmem());
  const candidates: Candidate[] = [];
  let kind: ScanResult['kind'] = 'unknown';
  let summary = 'Не удалось понять, что это за проект. Укажите команду запуска вручную.';
  let minecraftVersion: string | undefined;
  let javaRequired: number | undefined;

  const jars = files.filter(name => /\.jar$/i.test(name));
  const serverJars = jars.filter(name => SERVER_JAR.test(name));
  const isMinecraft = has('server.properties') || has('eula.txt') || serverJars.length > 0 || (has('plugins') && jars.length > 0);

  if (isMinecraft) {
    kind = 'minecraft';
    const jar = serverJars[0] ?? jars[0];
    const fromJar = jar ? /(\d+\.\d+(?:\.\d+)?)/.exec(jar)?.[1] : undefined;
    const fromVersionJson = readJson(path.join(dir, 'version.json'))?.name;
    minecraftVersion = fromJar ?? (typeof fromVersionJson === 'string' ? /(\d+\.\d+(?:\.\d+)?)/.exec(fromVersionJson)?.[1] : undefined);
    javaRequired = minecraftVersion ? javaForMinecraft(minecraftVersion) : undefined;
    const pick = javaRequired ? pickJava(runtimes, javaRequired) : { runtime: runtimes.filter(item => item.kind === 'java').sort((a, b) => b.major - a.major)[0] };
    const notes: string[] = [];
    if (!has('eula.txt')) notes.push('Файла eula.txt нет: при первом запуске сервер создаст его и остановится — в нём нужно поставить eula=true.');
    else { try { if (!/eula\s*=\s*true/i.test(fs.readFileSync(path.join(dir, 'eula.txt'), 'utf8'))) notes.push('В eula.txt не стоит eula=true — сервер не запустится, пока вы не примете лицензию Mojang.'); } catch { /* не читается */ } }
    if (pick.problem) notes.push(pick.problem);
    if (jar) {
      candidates.push({ label: `Сервер Minecraft${minecraftVersion ? ' ' + minecraftVersion : ''}: ${jar}`, type: 'minecraft', command: `java -Xms${Math.min(2, heap)}G -Xmx${heap}G -jar ${quote(jar)}`, stopCommand: 'stdin:stop', runtime: pick.runtime, runtimeProblem: pick.problem, notes, launch: { preset: 'minecraft', params: { jar, memoryMb } } });
    }
    const forgeRun = ['run.bat', 'run.sh'].find(has);
    if (forgeRun && has('libraries')) {
      candidates.push({ label: `Forge/NeoForge: ${forgeRun}`, type: 'minecraft', command: process.platform === 'win32' ? `${forgeRun}` : `./${forgeRun}`, stopCommand: 'stdin:stop', runtime: pick.runtime, runtimeProblem: pick.problem, notes: ['Объём памяти для Forge задаётся в файле user_jvm_args.txt (строка -Xmx…).', ...notes], launch: { preset: 'minecraft', params: { jar: forgeRun, memoryMb } } });
    }
    summary = `Сервер Minecraft${minecraftVersion ? ' ' + minecraftVersion : ''}${javaRequired ? `, нужна Java ${javaRequired}` : ''}.`;
    if (!jar && !forgeRun) { summary = 'Похоже на папку Minecraft-сервера, но .jar файла сервера не видно.'; }
  } else if (has('package.json')) {
    kind = 'node';
    const pkg = readJson(path.join(dir, 'package.json')) ?? {};
    const node = runtimes.find(item => item.kind === 'node');
    const notes: string[] = [];
    if (!has('node_modules') && (pkg.dependencies || pkg.devDependencies)) notes.push('Папки node_modules нет: сначала выполните «npm install» в этой папке.');
    if (pkg.scripts?.start) candidates.push({ label: 'npm start', type: 'node', command: 'npm start', stopCommand: 'signal', runtime: node, notes, launch: { preset: 'node', params: { mode: 'npm', npmScript: 'start' } } });
    const main = typeof pkg.main === 'string' ? pkg.main : ['index.js', 'server.js', 'app.js', 'main.js', 'bot.js', 'index.mjs'].find(has);
    if (main) candidates.push({ label: `node ${main}`, type: 'node', command: `node ${quote(main)}`, stopCommand: 'signal', runtime: node, notes, launch: { preset: 'node', params: { mode: 'file', script: main } } });
    summary = `Проект Node.js${pkg.name ? ` «${pkg.name}»` : ''}.`;
  } else if (has('requirements.txt') || has('pyproject.toml') || files.some(name => /\.py$/i.test(name))) {
    kind = 'python';
    const venvFolder = ['.venv', 'venv', 'env'].find(folder => fs.existsSync(path.join(dir, folder, process.platform === 'win32' ? 'Scripts' : 'bin', `python${EXE}`)));
    const venvPython = venvFolder ? path.join(dir, venvFolder, process.platform === 'win32' ? 'Scripts' : 'bin', `python${EXE}`) : undefined;
    const python = runtimes.find(item => item.kind === 'python');
    const main = ['main.py', 'bot.py', 'app.py', 'run.py', 'server.py', 'start.py', '__main__.py'].find(has) ?? files.find(name => /\.py$/i.test(name));
    const notes: string[] = [];
    if (!venvPython && has('requirements.txt')) notes.push('Виртуального окружения (venv) нет: создайте его и установите зависимости — «python -m venv .venv», затем «.venv/bin/pip install -r requirements.txt» (в Windows — «.venv\\Scripts\\pip»).');
    if (main) {
      const interpreter = venvPython ? quote(path.relative(dir, venvPython) || venvPython) : 'python';
      candidates.push({ label: `${venvPython ? 'Python из venv' : 'Python'}: ${main}`, type: 'python', command: `${interpreter} -u ${quote(main)}`, stopCommand: 'signal', runtime: venvPython ? undefined : python, notes, launch: { preset: 'python', params: { mode: 'file', script: main, venv: venvFolder ?? '' } } });
    }
    summary = `Проект Python${venvPython ? ' (есть виртуальное окружение)' : ''}.`;
  } else if (jars.length) {
    kind = 'java';
    const java = runtimes.filter(item => item.kind === 'java').sort((a, b) => b.major - a.major)[0];
    for (const jar of jars.slice(0, 5)) candidates.push({ label: `Java: ${jar}`, type: 'java', command: `java -Xmx${heap}G -jar ${quote(jar)}`, stopCommand: 'signal', runtime: java, notes: java ? [] : ['Java на компьютере не найдена.'], launch: { preset: 'custom', params: { command: `java -Xmx${heap}G -jar ${quote(jar)}`, type: 'java' } } });
    summary = 'Java-приложение (.jar).';
  } else if (files.some(name => /\.(dll)$/i.test(name)) && files.some(name => /\.runtimeconfig\.json$/i.test(name))) {
    kind = 'dotnet';
    const main = files.find(name => /\.runtimeconfig\.json$/i.test(name))!.replace(/\.runtimeconfig\.json$/i, '.dll');
    candidates.push({ label: `.NET: ${main}`, type: 'dotnet', command: `dotnet ${quote(main)}`, stopCommand: 'signal', notes: ['Нужен установленный .NET Runtime (команда «dotnet»).'], launch: { preset: 'dotnet', params: { mode: 'dll', target: main } } });
    summary = 'Приложение .NET.';
  }

  // Скрипты и программы запускаются из любой папки — добавляем как запасные варианты
  for (const script of files.filter(name => /^(start|run|launch|server)[-_\w]*\.(bat|cmd|sh|ps1)$/i.test(name)).slice(0, 4)) {
    const windows = /\.(bat|cmd)$/i.test(script), powershell = /\.ps1$/i.test(script);
    candidates.push({ label: `Скрипт: ${script}`, type: 'script', command: powershell ? `powershell -ExecutionPolicy Bypass -File ${quote(script)}` : windows ? quote(script) : `sh ${quote(script)}`, stopCommand: 'signal', notes: windows && process.platform !== 'win32' ? ['Это .bat-файл: он работает только в Windows.'] : [], launch: { preset: 'program', params: { file: script } } });
    if (kind === 'unknown') { kind = 'script'; summary = 'Найден скрипт запуска.'; }
  }
  if (kind === 'unknown') {
    const executable = files.find(name => process.platform === 'win32' ? /\.exe$/i.test(name) : (() => { try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); return !/\.(txt|md|json|yml|yaml|properties)$/i.test(name); } catch { return false; } })());
    if (executable) { kind = 'executable'; candidates.push({ label: `Программа: ${executable}`, type: 'executable', command: process.platform === 'win32' ? quote(executable) : `./${quote(executable)}`, stopCommand: 'signal', notes: [], launch: { preset: 'program', params: { file: executable } } }); summary = 'Исполняемый файл.'; }
  }

  return { dir, kind, summary, candidates, files: files.slice(0, 200), fileSets: groupFiles(dir, files), minecraftVersion, javaRequired };
}

/**
 * Анализ того, что указал пользователь: папка проекта ИЛИ конкретный файл запуска (E:\Games\Server\start.bat, D:\Projects\Website\server.js).
 * Для файла рабочей папкой становится папка, где он лежит, — поэтому относительные пути, конфигурационные файлы и зависимости рядом с ним
 * работают так же, как при запуске двойным щелчком. Команда записывается с ИМЕНЕМ файла (а не полным путём) именно ради этого.
 */
export async function scanPath(input: unknown, options: FindOptions & { runtimes?: RuntimeInfo[]; totalMemory?: number } = {}): Promise<ScanResult> {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) throw new UserError('Укажите путь к папке или файлу запуска', 400, 'invalid_request');
  const target = path.resolve(input.trim());
  let stats: fs.Stats;
  try { stats = fs.statSync(target); } catch { throw new UserError(`Путь не найден или недоступен: ${target}`, 404, 'not_found'); }
  if (stats.isDirectory()) return scanFolder(target, options);
  if (!stats.isFile()) throw new UserError(`Это не папка и не файл: ${target}`, 404, 'not_found');

  const dir = path.dirname(target);
  const name = path.basename(target);
  const runtimes = options.runtimes ?? await findRuntimes(options);
  const folder = await scanFolder(dir, { ...options, runtimes });
  const heap = suggestHeapGb(options.totalMemory);
  const extension = path.extname(name).toLowerCase();
  const node = runtimes.find(item => item.kind === 'node');
  const python = runtimes.find(item => item.kind === 'python');
  let own: Candidate | null = null;
  if (extension === '.bat' || extension === '.cmd') own = { label: `Файл Windows: ${name}`, type: 'script', command: quote(name), stopCommand: 'signal', notes: process.platform === 'win32' ? [] : ['Это .bat/.cmd-файл: он работает только в Windows.'], launch: { preset: 'program', params: { file: name } } };
  else if (extension === '.ps1') own = { label: `PowerShell: ${name}`, type: 'script', command: `powershell -ExecutionPolicy Bypass -File ${quote(name)}`, stopCommand: 'signal', notes: [], launch: { preset: 'program', params: { file: name } } };
  else if (extension === '.sh') own = { label: `Скрипт: ${name}`, type: 'script', command: `sh ${quote(name)}`, stopCommand: 'signal', notes: process.platform === 'win32' ? ['Для .sh в Windows нужен установленный sh (например, Git Bash или WSL).'] : [], launch: { preset: 'program', params: { file: name } } };
  else if (['.js', '.mjs', '.cjs'].includes(extension)) own = { label: `Node.js: ${name}`, type: 'node', command: `node ${quote(name)}`, stopCommand: 'signal', runtime: node, notes: [], launch: { preset: 'node', params: { mode: 'file', script: name } } };
  else if (extension === '.py') {
    const venvFolder = ['.venv', 'venv', 'env'].find(folderName => fs.existsSync(path.join(dir, folderName, process.platform === 'win32' ? 'Scripts' : 'bin', `python${EXE}`)));
    const venv = venvFolder ? path.join(dir, venvFolder, process.platform === 'win32' ? 'Scripts' : 'bin', `python${EXE}`) : undefined;
    own = { label: `${venv ? 'Python из venv' : 'Python'}: ${name}`, type: 'python', command: `${venv ? quote(path.relative(dir, venv)) : 'python'} -u ${quote(name)}`, stopCommand: 'signal', runtime: venv ? undefined : python, notes: [], launch: { preset: 'python', params: { mode: 'file', script: name, venv: venvFolder ?? '' } } };
  } else if (extension === '.jar') {
    // Для серверов Minecraft папка уже дала готовый вариант (с версией Java и памятью) — используем его
    const fromFolder = folder.candidates.find(candidate => candidate.command.includes(quote(name)));
    own = fromFolder ?? { label: `Java: ${name}`, type: 'java', command: `java -Xmx${heap}G -jar ${quote(name)}`, stopCommand: 'signal', runtime: runtimes.filter(item => item.kind === 'java').sort((a, b) => b.major - a.major)[0], notes: [], launch: { preset: 'custom', params: { command: `java -Xmx${heap}G -jar ${quote(name)}`, type: 'java' } } };
  } else if (extension === '.exe' || (process.platform !== 'win32' && (() => { try { fs.accessSync(target, fs.constants.X_OK); return !extension; } catch { return false; } })())) {
    own = { label: `Программа: ${name}`, type: 'executable', command: process.platform === 'win32' ? quote(name) : `./${quote(name)}`, stopCommand: 'signal', notes: [], launch: { preset: 'program', params: { file: name } } };
  } else if (extension === '.dll') own = { label: `.NET: ${name}`, type: 'dotnet', command: `dotnet ${quote(name)}`, stopCommand: 'signal', notes: ['Нужен установленный .NET Runtime (команда «dotnet»).'], launch: { preset: 'dotnet', params: { mode: 'dll', target: name } } };

  const rest = folder.candidates.filter(candidate => !own || candidate.command !== own.command);
  const candidates = own ? [own, ...rest] : rest;
  return {
    ...folder, file: name, candidates,
    kind: own ? own.type : folder.kind,
    summary: own ? `Файл запуска «${name}» (рабочая папка — ${dir}).` : `Тип файла «${name}» не распознан. Рабочая папка — ${dir}; команду запуска укажите вручную.`,
  };
}
