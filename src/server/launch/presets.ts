// Пресеты запуска: готовые «шаблоны» приложений (Minecraft, Node.js, Python, .NET, программа/скрипт, своя команда).
//
// Идея для новичка: вместо того чтобы вручную писать длинную команду вроде
//   java -Xms4G -Xmx4G -XX:+UseG1GC … -jar paper.jar
// человек выбирает пресет и заполняет понятные поля (файл, объём памяти, флаги), а панель САМА собирает команду.
//
// Модуль чистый: ничего не читает с диска и не запускает. Поэтому его легко проверять тестами и использовать в двух местах:
//  1. интерфейс получает из него описание полей (schema) и рисует форму сам — добавить пресет можно без правок интерфейса;
//  2. сервер при сохранении приложения заново собирает команду из тех же параметров — браузеру не доверяем.
//
// Проверка зависимостей (есть ли нужная Java, Node и т. д.) вынесена в dependencies.ts.

import { UserError } from '../common/errors.ts';
import { APP_TYPES, type AppType } from '../apps/app-types.ts';

export const PRESET_IDS = ['minecraft', 'node', 'python', 'dotnet', 'program', 'custom'] as const;
export type PresetId = (typeof PRESET_IDS)[number];
export type ParamValue = string | number | boolean;
export type Params = Record<string, ParamValue>;

/** Сохранённая настройка запуска: пресет и значения его полей. Хранится в базе (launch_json) и отдаётся интерфейсу. */
export interface LaunchConfig { preset: PresetId; params: Params }

export type FieldKind = 'file' | 'text' | 'select' | 'check' | 'memory' | 'runtime';
export interface FieldOption { value: string; label: string }
export interface FieldSpec {
  key: string;
  label: string;
  kind: FieldKind;
  placeholder?: string;
  hint?: string;
  default?: ParamValue;
  options?: FieldOption[];
  /** Для file: какие файлы из рабочей папки предлагать в подсказке. */
  accept?: 'jar' | 'node' | 'python' | 'dotnet' | 'program';
  /** Для runtime: какую среду выбирать из найденных. */
  runtime?: 'java' | 'node' | 'python';
  /** Поле рисуется внутри блока памяти (флажок «Xms = Xmx»). */
  group?: 'memory';
  /** Занимает всю ширину формы. */
  wide?: boolean;
  /** Показывать поле только когда другое поле имеет такое значение. */
  showIf?: { key: string; equals: ParamValue };
}
export interface PresetSpec {
  id: PresetId; icon: string; title: string; description: string; type: AppType; stopCommand: string; fields: FieldSpec[];
  /** После какого поля интерфейс вставляет поле «Порт» (порт — свойство приложения, а не пресета, но по смыслу стоит рядом с параметрами запуска). */
  portAfter: string;
}

export const MEMORY_MIN_MB = 256;
export const MEMORY_MAX_MB = 4 * 1024 * 1024; // 4 ТБ — верхняя граница «от опечаток», а не реальное ограничение

export const GC_OPTIONS: FieldOption[] = [
  { value: 'aikar', label: 'Aikar flags (оптимально для Minecraft)' },
  { value: 'g1', label: 'G1GC (стандартный сборщик Java)' },
  { value: 'zgc', label: 'ZGC (Java 21+, очень большие объёмы памяти)' },
  { value: 'none', label: 'Без флагов (как по умолчанию в Java)' },
];

const MODE_FILE_PORT_HINT = 'Если у приложения указан порт, он подставится вместо {port}. Пусто — порт в команду не добавляется (приложение читает его само, например из настроек или переменной окружения).';

const TYPE_TITLES: Record<string, string> = {
  auto: 'Определить само', minecraft: 'Minecraft-сервер', node: 'Node.js', python: 'Python', java: 'Java', dotnet: '.NET', executable: 'Программа', script: 'Скрипт', docker: 'Docker',
};

export const PRESETS: PresetSpec[] = [
  {
    id: 'minecraft', icon: '⛏', title: 'Minecraft', type: 'minecraft', stopCommand: 'stdin:stop', portAfter: 'gc',
    description: 'Java-сервер (Vanilla, Paper, Purpur, Fabric, Forge...). Нужна Java: для 1.18–1.20.4 — 17+, для 1.20.5–1.21.x — 21+, для 26.x (например, 26.3) — 25+. Порт передаётся аргументом --port. Остановка командой stop в консоль.',
    fields: [
      { key: 'jar', label: 'JAR-файл сервера', kind: 'file', accept: 'jar', placeholder: 'server.jar', wide: true, hint: 'Файл лежит в рабочей папке. Для Forge/NeoForge выберите run.bat или run.sh — память и флаги Forge задаются в user_jvm_args.txt.' },
      { key: 'memoryMb', label: 'ОЗУ (Xmx)', kind: 'memory', default: 4096, wide: true },
      { key: 'xmsEqualsXmx', label: 'Xms = Xmx — резервировать память сразу (рекомендуется для серверов)', kind: 'check', default: true, group: 'memory' },
      { key: 'gc', label: 'Сборщик мусора (GC)', kind: 'select', options: GC_OPTIONS, default: 'aikar' },
      { key: 'serverArgs', label: 'Аргументы сервера', kind: 'text', placeholder: '--world MyWorld' },
      { key: 'jvmArgs', label: 'Доп. JVM-аргументы', kind: 'text', placeholder: '-Dfile.encoding=UTF-8', hint: 'Окно сервера панель отключает сама (-Djava.awt.headless=true), сервером управляют через консоль панели. Чтобы окно открывалось, впишите сюда -Djava.awt.headless=false.' },
      { key: 'runtime', label: 'Java', kind: 'runtime', runtime: 'java', default: '', wide: true, hint: 'По умолчанию панель сама подбирает Java под версию Minecraft.' },
    ],
  },
  {
    id: 'node', icon: '⬢', title: 'Node.js', type: 'node', stopCommand: 'signal', portAfter: 'args',
    description: 'Приложение на Node.js: файл (node app.js) или скрипт из package.json (npm start). Остановка — мягким сигналом.',
    fields: [
      { key: 'mode', label: 'Как запускать', kind: 'select', default: 'file', options: [{ value: 'file', label: 'Файл — node app.js' }, { value: 'npm', label: 'Скрипт из package.json — npm start' }], wide: true },
      { key: 'script', label: 'Файл запуска', kind: 'file', accept: 'node', placeholder: 'index.js', wide: true, showIf: { key: 'mode', equals: 'file' } },
      { key: 'npmScript', label: 'Скрипт npm', kind: 'text', default: 'start', placeholder: 'start', showIf: { key: 'mode', equals: 'npm' } },
      { key: 'nodeArgs', label: 'Аргументы Node.js', kind: 'text', placeholder: '--max-old-space-size=2048', showIf: { key: 'mode', equals: 'file' } },
      { key: 'args', label: 'Аргументы приложения', kind: 'text', placeholder: '--config prod.json' },
      { key: 'portArg', label: 'Аргумент порта', kind: 'text', placeholder: '--port {port}', hint: MODE_FILE_PORT_HINT },
      { key: 'runtime', label: 'Node.js', kind: 'runtime', runtime: 'node', default: '', wide: true, hint: 'По умолчанию — Node.js, найденный на этом компьютере.' },
    ],
  },
  {
    id: 'python', icon: '🐍', title: 'Python', type: 'python', stopCommand: 'signal', portAfter: 'args',
    description: 'Скрипт или модуль Python. Если рядом есть виртуальное окружение (.venv, venv), панель использует его. Флаг -u нужен, чтобы вывод попадал в консоль сразу, а не пачкой.',
    fields: [
      { key: 'mode', label: 'Как запускать', kind: 'select', default: 'file', options: [{ value: 'file', label: 'Файл — python main.py' }, { value: 'module', label: 'Модуль — python -m package' }], wide: true },
      { key: 'script', label: 'Файл запуска', kind: 'file', accept: 'python', placeholder: 'main.py', wide: true, showIf: { key: 'mode', equals: 'file' } },
      { key: 'module', label: 'Модуль', kind: 'text', placeholder: 'bot.main', wide: true, showIf: { key: 'mode', equals: 'module' } },
      { key: 'venv', label: 'Виртуальное окружение', kind: 'text', placeholder: '.venv', hint: 'Папка внутри рабочей. Пусто — системный Python.' },
      { key: 'interpreter', label: 'Команда Python', kind: 'text', placeholder: 'python (Windows) или python3', hint: 'Нужна, только если не используется виртуальное окружение.' },
      { key: 'unbuffered', label: '-u — выводить текст в консоль сразу (рекомендуется)', kind: 'check', default: true, wide: true },
      { key: 'args', label: 'Аргументы приложения', kind: 'text', placeholder: '--config prod.json' },
      { key: 'portArg', label: 'Аргумент порта', kind: 'text', placeholder: '--port {port}', hint: MODE_FILE_PORT_HINT },
      { key: 'runtime', label: 'Python', kind: 'runtime', runtime: 'python', default: '', wide: true, hint: 'Используется, если виртуальное окружение не указано.' },
    ],
  },
  {
    id: 'dotnet', icon: '◆', title: '.NET', type: 'dotnet', stopCommand: 'signal', portAfter: 'args',
    description: 'Приложение .NET: собранный .dll (dotnet app.dll) или проект (dotnet run). Нужен установленный .NET Runtime подходящей версии — панель проверит.',
    fields: [
      { key: 'mode', label: 'Как запускать', kind: 'select', default: 'dll', options: [{ value: 'dll', label: 'Собранная программа — dotnet App.dll' }, { value: 'project', label: 'Проект — dotnet run --project App.csproj (нужен .NET SDK)' }], wide: true },
      { key: 'target', label: 'Файл приложения', kind: 'file', accept: 'dotnet', placeholder: 'App.dll', wide: true },
      { key: 'args', label: 'Аргументы приложения', kind: 'text', placeholder: '--environment Production' },
      { key: 'portArg', label: 'Аргумент порта', kind: 'text', placeholder: '--urls http://0.0.0.0:{port}', hint: MODE_FILE_PORT_HINT },
    ],
  },
  {
    id: 'program', icon: '▣', title: 'EXE / скрипт', type: 'executable', stopCommand: 'signal', portAfter: 'args',
    description: 'Готовая программа или скрипт: .exe, .bat, .cmd, .ps1, .sh или исполняемый файл Linux. Запускается из своей папки. Если это start.bat, панель заглянет внутрь и найдёт, какая Java или Node ему нужны.',
    fields: [
      { key: 'file', label: 'Файл', kind: 'file', accept: 'program', placeholder: 'start.bat', wide: true },
      { key: 'args', label: 'Аргументы', kind: 'text', placeholder: '--port 8080' },
      { key: 'portArg', label: 'Аргумент порта', kind: 'text', placeholder: '--port {port}', hint: MODE_FILE_PORT_HINT },
    ],
  },
  {
    id: 'custom', icon: '⌨', title: 'Своя команда', type: 'auto', stopCommand: 'signal', portAfter: 'type',
    description: 'Любая команда, как в командной строке. Панель ничего не подставляет — полный контроль, но и проверять придётся самому.',
    fields: [
      { key: 'command', label: 'Команда запуска', kind: 'text', placeholder: 'java -Xmx4G -jar server.jar', wide: true },
      { key: 'type', label: 'Тип приложения', kind: 'select', default: 'auto', options: APP_TYPES.map(value => ({ value, label: TYPE_TITLES[value] ?? value })) },
      { key: 'runtimePath', label: 'Папка среды выполнения', kind: 'text', placeholder: 'Папка с java/node/python (если не в PATH)', hint: 'Добавляется в PATH перед запуском.' },
    ],
  },
];

export const presetSpec = (id: unknown): PresetSpec | undefined => PRESETS.find(item => item.id === id);

/** Значения полей по умолчанию. */
export function defaultParams(spec: PresetSpec): Params {
  const params: Params = {};
  for (const field of spec.fields) {
    if (field.default !== undefined) params[field.key] = field.default;
    else params[field.key] = field.kind === 'check' ? false : field.kind === 'memory' ? 4096 : '';
  }
  return params;
}

/** Стартовый объём памяти: половина ОЗУ компьютера, но от 1 до 4 ГБ (как в готовых серверных сборках). */
export function defaultMemoryMb(totalBytes: number): number {
  const half = Math.floor(totalBytes / 1024 ** 3 / 2);
  return Math.max(1, Math.min(4, half)) * 1024;
}

/* ---------- проверка параметров ---------- */

const fail = (message: string): never => { throw new UserError(message, 400, 'invalid_request'); };
// Символы, которые в имени файла превратили бы команду во что-то другое (подстановка переменных, перенаправление, конвейер).
const BAD_FILE_CHARS = /["`$%!<>|*?\u0000-\u001f]/;

function normalizeField(spec: PresetSpec, field: FieldSpec, value: unknown): ParamValue {
  const label = `«${field.label}»`;
  switch (field.kind) {
    case 'check':
      if (typeof value !== 'boolean') return fail(`Поле ${label}: ожидается «да» или «нет»`);
      return value;
    case 'memory': {
      const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof number !== 'number' || !Number.isInteger(number) || number < MEMORY_MIN_MB || number > MEMORY_MAX_MB) return fail(`Поле ${label}: объём памяти от ${MEMORY_MIN_MB} МБ`);
      return number;
    }
    case 'select': {
      if (typeof value !== 'string' || !(field.options ?? []).some(option => option.value === value)) return fail(`Поле ${label}: выберите значение из списка`);
      return value;
    }
    case 'file': case 'runtime': case 'text': {
      if (typeof value !== 'string') return fail(`Поле ${label} должно быть текстом`);
      const text = value.trim();
      if (text.length > (field.kind === 'text' ? 2000 : 1024)) return fail(`Поле ${label} слишком длинное`);
      if (/[\u0000\r\n]/.test(text)) return fail(`Поле ${label} не может содержать переносы строк`);
      if (field.kind === 'file' && BAD_FILE_CHARS.test(text)) return fail(`Поле ${label}: в имени файла есть недопустимые символы (кавычки, $, %, !, < > | * ?)`);
      return text;
    }
  }
}

/** Проверяет присланную настройку: известный пресет, только его поля, правильные типы. Недостающие поля берутся по умолчанию. */
export function normalizeLaunch(raw: unknown): LaunchConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return fail('Настройка запуска: ожидается объект { preset, params }');
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) if (key !== 'preset' && key !== 'params') fail(`Настройка запуска: неизвестное поле «${key}»`);
  const spec = presetSpec(input.preset);
  if (!spec) return fail(`Пресет «${String(input.preset)}» неизвестен. Доступны: ${PRESET_IDS.join(', ')}`);
  const given = input.params === undefined ? {} : input.params;
  if (given === null || typeof given !== 'object' || Array.isArray(given)) return fail('Настройка запуска: params должен быть объектом');
  const known = new Set(spec.fields.map(field => field.key));
  // Параметры, которых пресет больше не имеет, но которые могли быть сохранены раньше: принимаем и молча отбрасываем (старые приложения открываются без ошибок)
  const retired = new Set(spec.id === 'minecraft' ? ['nogui'] : []);
  for (const key of Object.keys(given)) if (!known.has(key) && !retired.has(key)) fail(`Пресет «${spec.title}» не знает параметра «${key}»`);
  const params = defaultParams(spec);
  for (const field of spec.fields) {
    const value = (given as Record<string, unknown>)[field.key];
    if (value !== undefined) params[field.key] = normalizeField(spec, field, value);
  }
  return { preset: spec.id, params };
}

/** Читает launch_json из базы. Повреждённое значение — «настройки нет», а не ошибка (приложение продолжит запускаться по команде). */
export function parseLaunch(json: string | null | undefined): LaunchConfig | null {
  if (!json) return null;
  try { return normalizeLaunch(JSON.parse(json)); } catch { return null; }
}

/* ---------- сборка команды ---------- */

export interface BuildContext {
  platform?: string;
  /** Порт приложения: подставляется в аргумент порта. */
  port?: number | null;
  /** Оперативная память компьютера — для предупреждения «памяти больше, чем есть». */
  totalMemoryMb?: number;
}
export interface BuildResult { command: string; stopCommand: string; type: AppType; problems: string[]; warnings: string[] }

/** Имя файла с пробелами и спецсимволами — в кавычки (кавычек внутри имени быть не может — см. BAD_FILE_CHARS). */
export const quoteArg = (value: string): string => /[\s&^()';]/.test(value) ? `"${value}"` : value;

const words = (...parts: Array<string | false | null | undefined>): string => parts.filter((part): part is string => !!part && part.trim() !== '').map(part => part.trim()).join(' ');
const text = (params: Params, key: string): string => String(params[key] ?? '').trim();

/** 4096 → «4G», 1536 → «1536M»: так Java понимает объём памяти. */
export const javaMemory = (mb: number): string => mb % 1024 === 0 ? `${mb / 1024}G` : `${mb}M`;
export const memoryTitle = (mb: number): string => mb % 1024 === 0 ? `${mb / 1024} ГБ` : mb >= 1024 ? `${(mb / 1024).toFixed(1)} ГБ` : `${mb} МБ`;

/** Флаги сборщика мусора. Для кучи больше 12 ГБ Aikar рекомендует другие доли — берём их. */
export function gcFlags(gc: string, memoryMb: number): string[] {
  if (gc === 'g1') return ['-XX:+UseG1GC'];
  if (gc === 'zgc') return ['-XX:+UseZGC'];
  if (gc !== 'aikar') return [];
  const large = memoryMb > 12 * 1024;
  return [
    '-XX:+UseG1GC', '-XX:+ParallelRefProcEnabled', '-XX:MaxGCPauseMillis=200', '-XX:+UnlockExperimentalVMOptions', '-XX:+DisableExplicitGC', '-XX:+AlwaysPreTouch',
    `-XX:G1NewSizePercent=${large ? 40 : 30}`, `-XX:G1MaxNewSizePercent=${large ? 50 : 40}`, `-XX:G1HeapRegionSize=${large ? 16 : 8}M`, `-XX:G1ReservePercent=${large ? 15 : 20}`,
    '-XX:G1HeapWastePercent=5', '-XX:G1MixedGCCountTarget=4', `-XX:InitiatingHeapOccupancyPercent=${large ? 20 : 15}`, '-XX:G1MixedGCLiveThresholdPercent=90',
    '-XX:G1RSetUpdatingPauseTimePercent=5', '-XX:SurvivorRatio=32', '-XX:+PerfDisableSharedMem', '-XX:MaxTenuringThreshold=1',
    '-Dusing.aikars.flags=https://mcflags.emc.gs', '-Daikars.new.flags=true',
  ];
}

/** Режим Java «без экрана»: окно сервера Minecraft не открывается. */
export const HEADLESS = '-Djava.awt.headless=true';

/** Подставляет порт в шаблон «--port {port}». Возвращает пусто, если шаблона или порта нет. */
function portArgument(template: string, port: number | null | undefined, warnings: string[]): string {
  if (!template) return '';
  if (!port) { warnings.push('Аргумент порта задан, но у приложения не указан порт — в команду он не попал.'); return ''; }
  return template.replace(/\{port\}/g, String(port));
}

const hasPortArgument = (args: string): boolean => /(^|\s)(--port|-p|--server-port)([=\s]|$)/.test(args);

function buildMinecraft(params: Params, context: BuildContext, result: BuildResult): void {
  const file = text(params, 'jar');
  if (!file) { result.problems.push('Укажите JAR-файл сервера (или run.bat / run.sh для Forge).'); return; }
  const serverArgs = text(params, 'serverArgs');
  let port = '';
  if (context.port) {
    if (hasPortArgument(serverArgs)) result.warnings.push('Порт уже указан в аргументах сервера — отдельно --port не добавлен.');
    else port = `--port ${context.port}`;
  }
  const memoryMb = Number(params.memoryMb);
  if (context.totalMemoryMb && memoryMb > context.totalMemoryMb) result.warnings.push(`Выделено ${memoryTitle(memoryMb)}, а у компьютера всего ${memoryTitle(Math.round(context.totalMemoryMb))} — сервер не запустится.`);
  else if (context.totalMemoryMb && memoryMb > context.totalMemoryMb * 0.8) result.warnings.push(`Выделено ${memoryTitle(memoryMb)} из ${memoryTitle(Math.round(context.totalMemoryMb))} — для системы останется слишком мало.`);

  const script = /\.(bat|cmd|sh)$/i.exec(file);
  if (script) { // Forge/NeoForge: сам скрипт запускает Java, память задаётся в user_jvm_args.txt
    const run = /\.sh$/i.test(file) ? `sh ${quoteArg(file)}` : context.platform === 'win32' || /\.(bat|cmd)$/i.test(file) ? quoteArg(file) : `./${quoteArg(file)}`;
    if (/\.(bat|cmd)$/i.test(file) && context.platform && context.platform !== 'win32') result.problems.push('Файл .bat работает только в Windows. На Linux выберите run.sh.');
    // Скрипт сам запускает Java, флаги Java ему не передать — окно сервера отключается аргументом nogui
    result.command = words(run, 'nogui', serverArgs, port);
    result.warnings.push('Для Forge/NeoForge объём памяти и сборщик мусора задаются в файле user_jvm_args.txt — поля выше не применяются.');
    return;
  }
  const xms = params.xmsEqualsXmx === true ? `-Xms${javaMemory(memoryMb)}` : '';
  // Без аргумента nogui сервер Minecraft сам открывает своё окно (графическую консоль), если у Java есть экран. Чтобы окна не было, а в команде не было nogui,
  // Java запускается «без экрана»: сервер при этом окно не показывает. Стоит ДО пользовательских аргументов — их -Djava.awt.headless=false выигрывает.
  result.command = words('java', xms, `-Xmx${javaMemory(memoryMb)}`, ...gcFlags(text(params, 'gc'), memoryMb), HEADLESS, text(params, 'jvmArgs'), '-jar', quoteArg(file), serverArgs, port);
}

function buildNode(params: Params, context: BuildContext, result: BuildResult): void {
  const args = text(params, 'args');
  const port = portArgument(text(params, 'portArg'), context.port, result.warnings);
  if (params.mode === 'npm') {
    const script = text(params, 'npmScript') || 'start';
    if (!/^[\w:.@/-]+$/.test(script)) { result.problems.push('Имя скрипта npm: только буквы, цифры и знаки _ : . - /'); return; }
    const tail = words(args, port);
    result.command = words(script === 'start' ? 'npm start' : `npm run ${script}`, tail && `-- ${tail}`);
    return;
  }
  const script = text(params, 'script');
  if (!script) { result.problems.push('Укажите файл запуска (например, index.js).'); return; }
  result.command = words('node', text(params, 'nodeArgs'), quoteArg(script), args, port);
}

/** Путь к Python в виртуальном окружении: на Windows — Scripts\python.exe, на Linux — bin/python. */
export function venvPython(venv: string, platform: string): string {
  const clean = venv.replace(/[\\/]+$/, '');
  return platform === 'win32' ? `${clean.replace(/\//g, '\\')}\\Scripts\\python.exe` : `${clean.replace(/\\/g, '/')}/bin/python`;
}

function buildPython(params: Params, context: BuildContext, result: BuildResult): void {
  const platform = context.platform ?? process.platform;
  const venv = text(params, 'venv');
  const interpreter = venv ? quoteArg(platform === 'win32' || /^[A-Za-z]:/.test(venv) ? venvPython(venv, 'win32') : venvPython(venv, platform)) : text(params, 'interpreter') || (platform === 'win32' ? 'python' : 'python3');
  const unbuffered = params.unbuffered === true ? '-u' : '';
  const port = portArgument(text(params, 'portArg'), context.port, result.warnings);
  const args = text(params, 'args');
  if (params.mode === 'module') {
    const module = text(params, 'module');
    if (!module) { result.problems.push('Укажите модуль (например, bot.main).'); return; }
    if (!/^[A-Za-z_][\w.]*$/.test(module)) { result.problems.push('Имя модуля: латинские буквы, цифры, _ и точки (например, bot.main).'); return; }
    result.command = words(interpreter, unbuffered, '-m', module, args, port);
    return;
  }
  const script = text(params, 'script');
  if (!script) { result.problems.push('Укажите файл запуска (например, main.py).'); return; }
  result.command = words(interpreter, unbuffered, quoteArg(script), args, port);
}

function buildDotnet(params: Params, context: BuildContext, result: BuildResult): void {
  const target = text(params, 'target');
  if (!target) { result.problems.push('Укажите файл приложения (.dll или .csproj).'); return; }
  const args = text(params, 'args');
  const port = portArgument(text(params, 'portArg'), context.port, result.warnings);
  if (params.mode === 'project') {
    const tail = words(args, port);
    result.command = words('dotnet run --project', quoteArg(target), tail && `-- ${tail}`);
    return;
  }
  if (!/\.dll$/i.test(target)) result.warnings.push('Для режима «собранная программа» нужен файл .dll. Для .csproj выберите режим «Проект».');
  result.command = words('dotnet', quoteArg(target), args, port);
}

function buildProgram(params: Params, context: BuildContext, result: BuildResult): void {
  const platform = context.platform ?? process.platform;
  const file = text(params, 'file');
  if (!file) { result.problems.push('Укажите файл программы или скрипта.'); return; }
  const tail = words(text(params, 'args'), portArgument(text(params, 'portArg'), context.port, result.warnings));
  const extension = /\.([A-Za-z0-9]+)$/.exec(file)?.[1]?.toLowerCase() ?? '';
  const windows = platform === 'win32';
  if (extension === 'bat' || extension === 'cmd') {
    result.type = 'script';
    if (!windows) result.problems.push('Файлы .bat и .cmd работают только в Windows. На Linux нужен скрипт .sh.');
    result.command = words(quoteArg(file), tail);
  } else if (extension === 'ps1') {
    result.type = 'script';
    result.command = words(windows ? 'powershell -ExecutionPolicy Bypass -File' : 'pwsh -File', quoteArg(file), tail);
  } else if (extension === 'sh') {
    result.type = 'script';
    if (windows) result.warnings.push('Для .sh в Windows нужен установленный sh (например, Git Bash или WSL).');
    result.command = words('sh', quoteArg(file), tail);
  } else {
    if (extension === 'exe' && !windows) result.problems.push('Это программа для Windows — на Linux она не запустится.');
    if (['jar', 'py', 'js', 'mjs', 'cjs', 'dll'].includes(extension)) result.warnings.push(`Для файлов .${extension} лучше подойдёт пресет ${extension === 'jar' ? 'Minecraft или «Своя команда»' : extension === 'py' ? 'Python' : extension === 'dll' ? '.NET' : 'Node.js'}: он сам подберёт среду запуска.`);
    const relative = !windows && !/[\\/]/.test(file);
    result.command = words(relative ? `./${quoteArg(file)}` : quoteArg(file), tail);
  }
}

function buildCustom(params: Params, _context: BuildContext, result: BuildResult): void {
  const command = text(params, 'command');
  if (!command) { result.problems.push('Укажите команду запуска.'); return; }
  if (command.length > 4000) { result.problems.push('Команда слишком длинная (максимум 4000 символов).'); return; }
  result.command = command;
  result.type = (APP_TYPES as readonly string[]).includes(text(params, 'type')) ? text(params, 'type') as AppType : 'auto';
}

/** Собирает команду запуска из настройки. Ошибки заполнения (нет файла и т. п.) — в problems, а не исключением: интерфейс показывает их по ходу ввода. */
export function buildLaunch(config: LaunchConfig, context: BuildContext = {}): BuildResult {
  const spec = presetSpec(config.preset) as PresetSpec;
  const result: BuildResult = { command: '', stopCommand: spec.stopCommand, type: spec.type, problems: [], warnings: [] };
  const builders: Record<PresetId, (params: Params, context: BuildContext, result: BuildResult) => void> = {
    minecraft: buildMinecraft, node: buildNode, python: buildPython, dotnet: buildDotnet, program: buildProgram, custom: buildCustom,
  };
  builders[config.preset](config.params, context, result);
  return result;
}

