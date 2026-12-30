// Определение зависимостей запуска: «чего не хватает этому приложению, чтобы оно запустилось».
//
// Берёт настройку пресета (presets.ts), смотрит в рабочую папку и на компьютер и отвечает списком понятных пунктов:
//   ✓ Java 21.0.4 найдена — подходит для Minecraft 1.21.11
//   ⚠ В eula.txt не стоит eula=true
//   ✕ Нужна Java 21, но подходящей не найдено — вот что установить
// Пункты бывают разных видов (status): ok — всё хорошо, warn — запустится, но стоит обратить внимание,
// missing — без этого не запустится, info — просто сведения.
//
// Модуль ничего не запускает и не меняет, кроме коротких проверочных вызовов («java -version», «dotnet --list-runtimes»).
// Все обращения к системе подменяются в тестах (exec, env, portFree), поэтому результат не зависит от компьютера.

import fs from 'node:fs';
import path from 'node:path';
import { isPortFree } from '../apps/process-manager.ts';
import { defaultExec, type ExecFn } from '../monitoring/system-monitor.ts';
import { SERVER_JAR, javaForMinecraft, parseJavaVersion, pickJava, type RuntimeInfo } from './detect.ts';
import { buildLaunch, memoryTitle, type BuildResult, type LaunchConfig, type Params } from './presets.ts';

export type DependencyStatus = 'ok' | 'warn' | 'missing' | 'info';
export interface DependencyItem { id: string; title: string; status: DependencyStatus; detail: string; /** Что сделать, если пункт не в порядке. */ fix?: string }
export interface Preview extends BuildResult {
  /** Папка среды (например, Java), которую панель добавит в PATH при запуске. Пусто — используется то, что в PATH системы. */
  runtimePath: string;
  runtime?: RuntimeInfo;
  dependencies: DependencyItem[];
  minecraftVersion?: string;
  javaRequired?: number;
}
export interface PreviewOptions {
  /** Рабочая папка приложения. Пусто — проверки файлов пропускаются. */
  workingDir?: string;
  port?: number | null;
  runtimes: RuntimeInfo[];
  totalMemory?: number;
  /** Доступная физическая память на момент проверки, в байтах. */
  freeMemory?: number;
  platform?: string;
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
  portFree?: (port: number) => Promise<boolean>;
}

/* ---------- мелкие помощники ---------- */

const MAX_SCRIPT_BYTES = 64 * 1024;
const readText = (file: string, limit = MAX_SCRIPT_BYTES): string | null => {
  try {
    const handle = fs.openSync(file, 'r');
    try { const buffer = Buffer.alloc(limit); const read = fs.readSync(handle, buffer, 0, limit, 0); return buffer.subarray(0, read).toString('utf8'); } finally { fs.closeSync(handle); }
  } catch { return null; }
};
const readJson = (file: string): any => { const raw = readText(file, 1024 * 1024); if (raw === null) return null; try { return JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { return null; } };
const sizeTitle = (bytes: number): string => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} ГБ` : bytes >= 1024 ** 2 ? `${Math.round(bytes / 1024 ** 2)} МБ` : `${Math.max(1, Math.round(bytes / 1024))} КБ`;
const isDir = (target: string): boolean => { try { return fs.statSync(target).isDirectory(); } catch { return false; } };
const fileStat = (target: string): fs.Stats | null => { try { const stats = fs.statSync(target); return stats.isFile() ? stats : null; } catch { return null; } };

/** Ищет программу в PATH так же, как это сделала бы командная строка (в Windows — с расширениями из PATHEXT). */
export function findInPath(name: string, options: { env?: NodeJS.ProcessEnv; platform?: string; extraDirs?: string[] } = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const windows = platform === 'win32';
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
  const dirs = [...(options.extraDirs ?? []), ...(env[pathKey] ?? '').split(windows ? ';' : ':')].filter(Boolean);
  const extensions = windows ? (path.extname(name) ? [''] : (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)) : [''];
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = path.join(dir.replace(/^"|"$/g, ''), name + extension);
      try {
        const stats = fs.statSync(candidate);
        if (!stats.isFile()) continue;
        if (!windows) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch { /* нет такого файла в этой папке */ }
    }
  }
  return null;
}

/** «java -version» пишет в stderr — берём оба потока. */
async function probeJava(binary: string, exec: ExecFn): Promise<{ version: string; major: number } | null> {
  try { return parseJavaVersion(await exec(binary, ['-version'], 5000).catch((error: { stderr?: string }) => error?.stderr ?? '')); } catch { return null; }
}

/* ---------- разбор скриптов запуска (start.bat, start.sh) ---------- */

export interface ScriptAnalysis {
  tools: Array<'java' | 'node' | 'npm' | 'python' | 'dotnet'>;
  jar?: string;
  xmx?: string;
  /** Java, указанная в скрипте явно: каталог из JAVA_HOME или полный путь к java. */
  javaHome?: string;
  javaBinary?: string;
  hasPause: boolean;
}

const tokenize = (line: string): string[] => (line.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map(token => token.replace(/^["']|["']$/g, ''));
const baseName = (token: string): string => token.split(/[\\/]/).pop()!.toLowerCase();
const hasVariable = (value: string): boolean => /%[^%]+%|\$\{?\w+/.test(value);

/** Ищет в тексте скрипта, какие программы он запускает: Java (с jar и -Xmx), Node, Python, .NET. */
export function analyzeScript(source: string): ScriptAnalysis {
  const result: ScriptAnalysis = { tools: [], hasPause: false };
  const add = (tool: ScriptAnalysis['tools'][number]) => { if (!result.tools.includes(tool)) result.tools.push(tool); };
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^(rem\b|::|#)/i.test(line) || /^@?echo\b/i.test(line)) continue;
    if (/^pause\b/i.test(line)) { result.hasPause = true; continue; }
    const home = /^(?:@?set\s+"?|export\s+)JAVA_HOME=("?)(.+?)\1"?\s*$/i.exec(line);
    if (home && !hasVariable(home[2])) { result.javaHome = home[2].trim(); continue; }
    const tokens = tokenize(line);
    for (let i = 0; i < tokens.length; i++) {
      const name = baseName(tokens[i]);
      if (/^javaw?(\.exe)?$/.test(name)) {
        add('java');
        if (/[\\/]/.test(tokens[i]) && !hasVariable(tokens[i])) result.javaBinary ??= tokens[i];
        const rest = tokens.slice(i + 1);
        const jar = rest.indexOf('-jar');
        if (jar >= 0 && rest[jar + 1]) result.jar ??= rest[jar + 1];
        result.xmx ??= rest.find(token => /^-Xmx\d+[kKmMgG]?$/.test(token))?.slice(4);
      } else if (/^node(\.exe)?$/.test(name)) add('node');
      else if (/^npm(\.cmd)?$/.test(name)) add('npm');
      else if (/^python3?(\.exe)?$/.test(name)) add('python');
      else if (/^dotnet(\.exe)?$/.test(name)) add('dotnet');
    }
  }
  return result;
}

/* ---------- .NET ---------- */

export interface DotnetRuntime { name: string; version: string; major: number }

/** Разбор вывода «dotnet --list-runtimes»: строки вида «Microsoft.NETCore.App 8.0.10 [C:\Program Files\dotnet\shared\…]». */
export function parseDotnetRuntimes(output: string): DotnetRuntime[] {
  const result: DotnetRuntime[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*([\w.]+)\s+(\d+)\.(\d+)\.(\d+)(?:-[\w.]+)?\s+\[/.exec(line);
    if (match) result.push({ name: match[1], version: `${match[2]}.${match[3]}.${match[4]}`, major: Number(match[2]) });
  }
  return result;
}

/** Какие платформы требует собранная программа .NET (из файла «Имя.runtimeconfig.json» рядом с .dll). */
export function readRuntimeConfig(dllPath: string): Array<{ name: string; version: string; major: number }> {
  const config = readJson(dllPath.replace(/\.dll$/i, '.runtimeconfig.json'));
  const options = config?.runtimeOptions;
  if (!options) return [];
  const list = Array.isArray(options.frameworks) ? options.frameworks : options.framework ? [options.framework] : [];
  return list.filter((item: any) => typeof item?.name === 'string' && typeof item?.version === 'string')
    .map((item: any) => ({ name: item.name as string, version: item.version as string, major: Number.parseInt(item.version, 10) }));
}

/* ---------- Minecraft ---------- */

const versionFromName = (name: string): string | undefined => /(\d+\.\d+(?:\.\d+)?)/.exec(name)?.[1];

/** Версия Minecraft: из имени jar, из version.json, из папки versions/ или из имени любого серверного jar рядом. */
export function detectMinecraftVersion(dir: string, jar: string): string | undefined {
  const fromJar = versionFromName(path.basename(jar));
  if (fromJar && /\.jar$/i.test(jar)) return fromJar;
  const fromJson = readJson(path.join(dir, 'version.json'))?.name;
  if (typeof fromJson === 'string' && versionFromName(fromJson)) return versionFromName(fromJson);
  // Paper и Vanilla при первом запуске раскладывают файлы в versions/<версия>/ — так видна версия даже у файла с именем server.jar
  try {
    const versions = fs.readdirSync(path.join(dir, 'versions'), { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d+\.\d+(\.\d+)?$/.test(entry.name)).map(entry => entry.name);
    versions.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    if (versions.length) return versions[versions.length - 1];
  } catch { /* папки versions нет */ }
  try {
    for (const name of fs.readdirSync(dir)) if (SERVER_JAR.test(name) && versionFromName(name)) return versionFromName(name);
  } catch { /* папки нет */ }
  return undefined;
}

/** Начиная с Java 17 серверы Minecraft работают и на более новой Java (так сказано в описании пресета: «17+», «21+»); для старых версий новая Java ломает моды и плагины. */
const NEWER_JAVA_SAFE_FROM = 17;

type JavaResolution = { items: DependencyItem[]; runtime?: RuntimeInfo; runtimePath: string };

/** Подбирает Java и описывает результат пунктами. requested — Java, выбранная вручную (папка bin); required — нужная версия, если известна. */
async function resolveJava(options: { runtimes: RuntimeInfo[]; requested: string; required?: number; reason: string; exec: ExecFn; platform: string }): Promise<JavaResolution> {
  const { runtimes, requested, required, reason, exec, platform } = options;
  const javas = runtimes.filter(item => item.kind === 'java').sort((a, b) => a.major - b.major);
  const same = (a: string, b: string) => platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
  const install = `Установите Java ${required ?? 21} (например, Eclipse Temurin: adoptium.net) и нажмите «Проверить заново».`;
  let runtime: RuntimeInfo | undefined;
  let problem: string | undefined;

  if (requested) {
    runtime = javas.find(item => same(item.binDir, requested) || same(item.path, requested));
    if (!runtime) {
      const dir = isDir(requested) ? requested : path.dirname(requested);
      const binary = path.join(dir, platform === 'win32' ? 'java.exe' : 'java');
      const parsed = fileStat(binary) ? await probeJava(binary, exec) : null;
      if (!parsed) return { items: [{ id: 'java', title: 'Java', status: 'missing', detail: `По указанному пути Java не найдена: ${requested}`, fix: 'Выберите Java из списка или оставьте «Подобрать автоматически».' }], runtimePath: requested };
      runtime = { kind: 'java', ...parsed, path: binary, binDir: dir, source: 'указано вручную' };
    }
    if (required && runtime.major < required) problem = `Нужна Java ${required}, а выбрана ${runtime.major} — ${reason} с ней не запустится.`;
    else if (required && runtime.major > required && required < NEWER_JAVA_SAFE_FROM) problem = `Нужна Java ${required}, выбрана более новая (${runtime.major}) — возможны проблемы.`;
  } else if (required) {
    const pick = pickJava(javas, required);
    runtime = pick.runtime;
    problem = pick.runtime && pick.runtime.major > required && required >= NEWER_JAVA_SAFE_FROM ? undefined : pick.problem; // новее нужной — не проблема для современных серверов
    if (!runtime) return { items: [{ id: 'java', title: 'Java', status: 'missing', detail: pick.problem ?? `Нужна Java ${required}, но подходящей не найдено.`, fix: install }], runtimePath: '' };
  } else {
    runtime = [...javas].reverse()[0];
    if (!runtime) return { items: [{ id: 'java', title: 'Java', status: 'missing', detail: 'Java на этом компьютере не найдена.', fix: install }], runtimePath: '' };
  }
  const found = `Java ${runtime.version} (${runtime.path}, ${runtime.source})`;
  const status: DependencyStatus = problem ? (runtime.major < (required ?? 0) ? 'missing' : 'warn') : 'ok';
  const detail = problem ? `${found}. ${problem}` : required ? `${found} — подходит: ${reason} нужна Java ${required}${runtime.major > required ? ' или новее' : ''}.` : found;
  return { items: [{ id: 'java', title: 'Java', status, detail, ...(problem ? { fix: install } : {}) }], runtime, runtimePath: runtime.binDir };
}

/* ---------- главная функция ---------- */

export async function previewLaunch(config: LaunchConfig, options: PreviewOptions): Promise<Preview> {
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? defaultExec;
  const env = options.env ?? process.env;
  const portFree = options.portFree ?? isPortFree;
  const totalMb = options.totalMemory ? options.totalMemory / 1024 ** 2 : undefined;
  const built = buildLaunch(config, { platform, port: options.port, totalMemoryMb: totalMb });
  const params = config.params as Params;
  const str = (key: string): string => String(params[key] ?? '').trim();
  const items: DependencyItem[] = [];
  const preview: Preview = { ...built, runtimePath: '', dependencies: items };
  const dir = options.workingDir?.trim() ? path.resolve(options.workingDir.trim()) : '';
  const dirOk = !!dir && isDir(dir);
  const at = (name: string): string => path.resolve(dir || '.', name);

  if (!dir) items.push({ id: 'dir', title: 'Рабочая папка', status: 'info', detail: 'Папка проекта не выбрана — наличие файлов проверить нельзя.' });
  else if (!dirOk) items.push({ id: 'dir', title: 'Рабочая папка', status: 'missing', detail: `Папка не найдена или недоступна: ${dir}`, fix: 'Проверьте путь и что диск подключён.' });

  /** Проверка, что файл лежит в рабочей папке. */
  const checkFile = (name: string, title: string, id = 'file'): fs.Stats | null => {
    if (!name || !dirOk) return null;
    const stats = fileStat(at(name));
    if (stats) items.push({ id, title, status: 'ok', detail: `${name} найден (${sizeTitle(stats.size)})` });
    else items.push({ id, title, status: 'missing', detail: `Файл «${name}» не найден в папке ${dir}`, fix: 'Выберите файл из подсказки в поле или нажмите «Обзор…».' });
    return stats;
  };
  const checkPort = async () => {
    if (!options.port) return;
    if (await portFree(options.port)) items.push({ id: 'port', title: `Порт ${options.port}`, status: 'ok', detail: 'Свободен.' });
    else items.push({ id: 'port', title: `Порт ${options.port}`, status: 'warn', detail: 'Сейчас занят другим процессом — приложение не запустится, пока он не освободится.', fix: 'Остановите программу, занявшую порт, или выберите другой порт.' });
  };
  const javaFor = async (required: number | undefined, reason: string, requested: string, apply = true) => {
    const resolved = await resolveJava({ runtimes: options.runtimes, requested, required, reason, exec, platform });
    items.push(...resolved.items);
    if (apply) { preview.runtime = resolved.runtime; preview.runtimePath = requested || resolved.runtimePath; }
    return resolved;
  };
  const nodeRuntime = (requested: string) => options.runtimes.find(item => item.kind === 'node' && (!requested || path.resolve(item.binDir) === path.resolve(requested)));

  switch (config.preset) {
    case 'minecraft': {
      const jar = str('jar');
      checkFile(jar, 'Файл сервера', 'jar');
      const version = jar ? detectMinecraftVersion(dirOk ? dir : '', jar) : undefined;
      preview.minecraftVersion = version;
      preview.javaRequired = version ? javaForMinecraft(version) : undefined;
      if (!/\.(bat|cmd|sh)$/i.test(jar)) {
        await javaFor(preview.javaRequired, version ? `для Minecraft ${version}` : 'сервер', str('runtime'));
        if (!version) items.push({ id: 'mcversion', title: 'Версия Minecraft', status: 'info', detail: 'По имени файла версию определить не удалось, поэтому подобрана самая новая Java. Для старых серверов (до 1.20.5) может понадобиться Java 17 — выберите её вручную.' });
      } else if (version) {
        items.push({ id: 'java', title: 'Java', status: 'info', detail: `Forge/NeoForge запускает Java сам. Для Minecraft ${version} нужна Java ${javaForMinecraft(version)} — она должна быть в PATH.` });
      }
      if (dirOk) {
        const eula = readText(at('eula.txt'), 4096);
        if (eula === null) items.push({ id: 'eula', title: 'Лицензия Mojang (eula.txt)', status: 'info', detail: 'Файла нет: при первом запуске сервер создаст его и остановится.', fix: 'Откройте eula.txt и поставьте eula=true, затем запустите сервер снова.' });
        else if (/eula\s*=\s*true/i.test(eula)) items.push({ id: 'eula', title: 'Лицензия Mojang (eula.txt)', status: 'ok', detail: 'Принята (eula=true).' });
        else items.push({ id: 'eula', title: 'Лицензия Mojang (eula.txt)', status: 'warn', detail: 'В eula.txt не стоит eula=true — сервер не запустится.', fix: 'Откройте eula.txt и поставьте eula=true.' });
      }
      const memoryMb = Number(params.memoryMb);
      if (Number.isFinite(memoryMb) && memoryMb > 0) {
        const freeMb = options.freeMemory === undefined ? undefined : Math.max(0, Math.floor(options.freeMemory / 1024 ** 2));
        const lowMemory = freeMb !== undefined && memoryMb > freeMb;
        const detail = `Серверу задан лимит ${memoryTitle(memoryMb)}.` + (freeMb === undefined ? '' : ` Сейчас доступно ${memoryTitle(freeMb)} ОЗУ.`);
        items.push({ id: 'memory', title: 'Память', status: lowMemory ? 'warn' : 'ok', detail,
          ...(lowMemory ? { fix: 'Доступной памяти меньше заданного лимита. Проверьте нагрузку и настройки сервера; лимит не означает фактическое потребление.' } : {}) });
      }
      await checkPort();
      break;
    }

    case 'node': {
      const requested = str('runtime');
      const node = nodeRuntime(requested);
      if (node) { items.push({ id: 'node', title: 'Node.js', status: 'ok', detail: `Node.js ${node.version} (${node.path})` }); preview.runtime = node; preview.runtimePath = requested || node.binDir; }
      else { const found = findInPath('node', { env, platform }); items.push(found ? { id: 'node', title: 'Node.js', status: 'ok', detail: `Node.js найден в PATH: ${found}` } : { id: 'node', title: 'Node.js', status: 'missing', detail: 'Node.js не найден.', fix: 'Установите Node.js LTS с nodejs.org и нажмите «Проверить заново».' }); preview.runtimePath = requested; }
      if (dirOk) {
        const pkg = readJson(at('package.json'));
        if (pkg) {
          const need = typeof pkg.engines?.node === 'string' ? Number.parseInt(String(pkg.engines.node).replace(/^[^\d]*/, ''), 10) : NaN;
          if (Number.isFinite(need) && node) items.push(node.major >= need ? { id: 'engines', title: 'Версия Node.js', status: 'ok', detail: `Проекту нужна Node.js ${need}+ (engines в package.json), установлена ${node.major}.` } : { id: 'engines', title: 'Версия Node.js', status: 'missing', detail: `Проекту нужна Node.js ${need}+, а найдена ${node.major}.`, fix: `Установите Node.js ${need} или новее.` });
          const hasDeps = Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length > 0;
          if (hasDeps) items.push(isDir(at('node_modules')) ? { id: 'modules', title: 'Зависимости (node_modules)', status: 'ok', detail: 'Папка node_modules есть.' } : { id: 'modules', title: 'Зависимости (node_modules)', status: 'warn', detail: 'Папки node_modules нет — пакеты проекта не установлены.', fix: `В папке проекта выполните: npm install` });
          if (params.mode === 'npm') {
            const script = str('npmScript') || 'start';
            items.push(pkg.scripts?.[script] ? { id: 'npmscript', title: `Скрипт «${script}»`, status: 'ok', detail: `В package.json: ${String(pkg.scripts[script]).slice(0, 120)}` } : { id: 'npmscript', title: `Скрипт «${script}»`, status: 'missing', detail: `В package.json нет скрипта «${script}».`, fix: `Доступные скрипты: ${Object.keys(pkg.scripts ?? {}).join(', ') || 'нет'}.` });
          }
        } else if (params.mode === 'npm') items.push({ id: 'package', title: 'package.json', status: 'missing', detail: 'В рабочей папке нет package.json — npm-скрипт запустить не из чего.', fix: 'Выберите режим «Файл» или другую папку.' });
      }
      if (params.mode === 'npm') {
        const found = findInPath('npm', { env, platform, extraDirs: node ? [node.binDir] : [] });
        items.push(found ? { id: 'npm', title: 'npm', status: 'ok', detail: found } : { id: 'npm', title: 'npm', status: 'warn', detail: 'Команда npm не найдена в PATH.', fix: 'Установите Node.js целиком (npm идёт вместе с ним).' });
      } else checkFile(str('script'), 'Файл запуска', 'script');
      await checkPort();
      break;
    }

    case 'python': {
      const venv = str('venv');
      if (venv) {
        const python = path.resolve(dir || '.', platform === 'win32' ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python'));
        if (fileStat(python)) {
          const version = /Python (\S+)/.exec(await exec(python, ['--version'], 4000).catch(() => '') || '')?.[1];
          items.push({ id: 'venv', title: 'Виртуальное окружение', status: 'ok', detail: `${venv} найдено${version ? ` (Python ${version})` : ''}.` });
        } else if (dirOk) items.push({ id: 'venv', title: 'Виртуальное окружение', status: 'missing', detail: `В «${venv}» нет Python — окружение не создано.`, fix: platform === 'win32' ? `В папке проекта: python -m venv ${venv}  и  ${venv}\\Scripts\\pip install -r requirements.txt` : `В папке проекта: python3 -m venv ${venv}  &&  ${venv}/bin/pip install -r requirements.txt` });
      } else {
        const requested = str('runtime');
        const python = options.runtimes.find(item => item.kind === 'python' && (!requested || path.resolve(item.binDir) === path.resolve(requested)));
        if (python) { items.push({ id: 'python', title: 'Python', status: 'ok', detail: `Python ${python.version} (${python.path})` }); preview.runtime = python; preview.runtimePath = requested || python.binDir; }
        else items.push({ id: 'python', title: 'Python', status: 'missing', detail: 'Python не найден.', fix: 'Установите Python с python.org (в Windows отметьте «Add python.exe to PATH») и нажмите «Проверить заново».' });
        if (dirOk) {
          const existing = ['.venv', 'venv', 'env'].find(name => fileStat(path.join(dir, name, platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python'))));
          if (existing) items.push({ id: 'venv-hint', title: 'Виртуальное окружение', status: 'info', detail: `В папке есть окружение «${existing}», но оно не используется.`, fix: `Впишите «${existing}» в поле «Виртуальное окружение».` });
          else if (fileStat(at('requirements.txt'))) items.push({ id: 'venv-hint', title: 'Зависимости проекта', status: 'warn', detail: 'Есть requirements.txt, но виртуального окружения нет — пакеты придётся ставить в системный Python.', fix: platform === 'win32' ? 'В папке проекта: python -m venv .venv  и  .venv\\Scripts\\pip install -r requirements.txt, затем впишите .venv в поле «Виртуальное окружение».' : 'В папке проекта: python3 -m venv .venv  &&  .venv/bin/pip install -r requirements.txt, затем впишите .venv в поле «Виртуальное окружение».' });
        }
      }
      if (params.mode !== 'module') checkFile(str('script'), 'Файл запуска', 'script');
      await checkPort();
      break;
    }

    case 'dotnet': {
      const dotnet = findInPath('dotnet', { env, platform });
      if (!dotnet) { items.push({ id: 'dotnet', title: '.NET', status: 'missing', detail: 'Команда dotnet не найдена.', fix: 'Установите .NET (Runtime для готовых программ, SDK для проектов) с dotnet.microsoft.com/download.' }); }
      else if (params.mode === 'project') {
        const sdks = await exec('dotnet', ['--list-sdks'], 6000).catch(() => '');
        items.push(sdks.trim() ? { id: 'dotnet', title: '.NET SDK', status: 'ok', detail: `Найден: ${sdks.trim().split(/\r?\n/)[0]}` } : { id: 'dotnet', title: '.NET SDK', status: 'missing', detail: 'Установлен только Runtime — для «dotnet run» нужен SDK.', fix: 'Установите .NET SDK с dotnet.microsoft.com/download.' });
      } else {
        const installed = parseDotnetRuntimes(await exec('dotnet', ['--list-runtimes'], 6000).catch(() => ''));
        const target = str('target');
        const needs = dirOk && target ? readRuntimeConfig(at(target)) : [];
        if (!needs.length) items.push({ id: 'dotnet', title: '.NET Runtime', status: installed.length ? 'ok' : 'warn', detail: installed.length ? `Установлено: ${[...new Set(installed.map(item => `${item.name} ${item.major}.x`))].join(', ')}. Какая версия нужна программе, определить не удалось (нет файла .runtimeconfig.json).` : 'Команда dotnet найдена, но ни одного Runtime нет.' });
        for (const need of needs) {
          const sameMajor = installed.find(item => item.name === need.name && item.major === need.major);
          const newer = installed.find(item => item.name === need.name && item.major > need.major);
          const title = `${need.name} ${need.major}`;
          if (sameMajor) items.push({ id: `dotnet-${need.name}`, title, status: 'ok', detail: `Нужна ${need.version}, установлена ${sameMajor.version}.` });
          else if (newer) items.push({ id: `dotnet-${need.name}`, title, status: 'warn', detail: `Нужна версия ${need.major}, установлена только ${newer.major} — программа запустится, лишь если разрешён переход на новую версию (rollForward).`, fix: `Лучше установить .NET ${need.major} Runtime.` });
          else items.push({ id: `dotnet-${need.name}`, title, status: 'missing', detail: `Нужна ${need.name} ${need.version}, но она не установлена.`, fix: `Установите .NET ${need.major} Runtime с dotnet.microsoft.com/download.` });
        }
      }
      checkFile(str('target'), 'Файл приложения', 'target');
      await checkPort();
      break;
    }

    case 'program': {
      const file = str('file');
      const stats = checkFile(file, 'Файл', 'file');
      if (stats && dirOk && /\.(bat|cmd|sh|ps1)$/i.test(file)) {
        const analysis = analyzeScript(readText(at(file)) ?? '');
        if (analysis.tools.length) items.push({ id: 'script', title: 'Что запускает скрипт', status: 'info', detail: `${analysis.tools.map(tool => ({ java: 'Java', node: 'Node.js', npm: 'npm', python: 'Python', dotnet: '.NET' })[tool]).join(', ')}${analysis.jar ? ` · файл: ${analysis.jar}` : ''}${analysis.xmx ? ` · память: -Xmx${analysis.xmx}` : ''}` });
        if (analysis.tools.includes('java')) {
          const version = detectMinecraftVersion(dir, analysis.jar ?? '');
          preview.minecraftVersion = version;
          preview.javaRequired = version ? javaForMinecraft(version) : undefined;
          const own = analysis.javaBinary ?? (analysis.javaHome ? path.join(analysis.javaHome, 'bin', platform === 'win32' ? 'java.exe' : 'java') : '');
          if (own) {
            const parsed = fileStat(own) ? await probeJava(own, exec) : null;
            items.push(parsed ? { id: 'java', title: 'Java из скрипта', status: preview.javaRequired && parsed.major < preview.javaRequired ? 'missing' : 'ok', detail: `Скрипт использует свою Java ${parsed.version} (${own}).${preview.javaRequired && parsed.major < preview.javaRequired ? ` Для Minecraft ${version} нужна Java ${preview.javaRequired}.` : ''}`, ...(preview.javaRequired && parsed.major < preview.javaRequired ? { fix: `Укажите в скрипте Java ${preview.javaRequired}+ или установите её.` } : {}) } : { id: 'java', title: 'Java из скрипта', status: 'missing', detail: `Скрипт указывает Java «${own}», но такого файла нет.`, fix: 'Исправьте путь в скрипте или установите Java.' });
          } else await javaFor(preview.javaRequired, version ? `для Minecraft ${version}` : 'скрипту', '');
        }
        if (analysis.tools.includes('node') || analysis.tools.includes('npm')) {
          const node = nodeRuntime('');
          items.push(node ? { id: 'node', title: 'Node.js', status: 'ok', detail: `Node.js ${node.version}` } : { id: 'node', title: 'Node.js', status: findInPath('node', { env, platform }) ? 'ok' : 'missing', detail: findInPath('node', { env, platform }) ? 'Node.js найден в PATH.' : 'Скрипт запускает Node.js, но он не найден.', ...(findInPath('node', { env, platform }) ? {} : { fix: 'Установите Node.js LTS с nodejs.org.' }) });
          if (node && !preview.runtimePath) preview.runtimePath = node.binDir;
        }
        if (analysis.tools.includes('python')) {
          const python = options.runtimes.find(item => item.kind === 'python');
          items.push(python ? { id: 'python', title: 'Python', status: 'ok', detail: `Python ${python.version}` } : { id: 'python', title: 'Python', status: 'missing', detail: 'Скрипт запускает Python, но он не найден.', fix: 'Установите Python с python.org.' });
        }
        if (analysis.tools.includes('dotnet') && !findInPath('dotnet', { env, platform })) items.push({ id: 'dotnet', title: '.NET', status: 'missing', detail: 'Скрипт запускает dotnet, но команда не найдена.', fix: 'Установите .NET с dotnet.microsoft.com/download.' });
        if (analysis.hasPause) items.push({ id: 'pause', title: 'Команда pause в скрипте', status: 'warn', detail: 'После остановки сервера скрипт будет ждать нажатия клавиши, и панель будет считать приложение работающим.', fix: 'Удалите строку pause из скрипта.' });
        if (!analysis.tools.length) items.push({ id: 'script', title: 'Что запускает скрипт', status: 'info', detail: 'Известных программ (Java, Node.js, Python, .NET) в скрипте не найдено.' });
      } else if (stats) items.push({ id: 'script', title: 'Зависимости', status: 'info', detail: 'Для готовой программы панель внешние зависимости определить не может.' });
      await checkPort();
      break;
    }

    case 'custom': {
      preview.runtimePath = str('runtimePath');
      const first = tokenize(str('command'))[0] ?? '';
      const name = baseName(first).replace(/\.(exe|cmd|bat)$/, '');
      if (name === 'java') await javaFor(undefined, 'приложению', '');
      else if (['node', 'npm', 'python', 'python3', 'dotnet'].includes(name)) {
        const found = findInPath(name, { env, platform, extraDirs: options.runtimes.filter(item => item.kind === 'node' || item.kind === 'python').map(item => item.binDir) });
        items.push(found ? { id: name, title: name, status: 'ok', detail: `Найдена: ${found}` } : { id: name, title: name, status: 'missing', detail: `Команда «${name}» не найдена в PATH.`, fix: 'Установите нужную программу и нажмите «Проверить заново».' });
      } else items.push({ id: 'custom', title: 'Своя команда', status: 'info', detail: 'Панель не проверяет собственные команды: убедитесь, что программа установлена и доступна из рабочей папки.' });
      await checkPort();
      break;
    }
  }

  return preview;
}
