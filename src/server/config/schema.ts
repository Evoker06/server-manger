// Схема настроек Server Manager: ВСЕ параметры, их значения по умолчанию, допустимые границы и описания.
//
// Это единственное место, где перечислены настройки. На нём построено всё остальное:
//  - проверка config.json при запуске (понятные сообщения об ошибках);
//  - создание полного config.json при первом запуске (пользователь видит все параметры и может их менять);
//  - маскирование секретов в интерфейсе;
//  - справочник параметров в README (npm run config:init --reference) и будущая страница «Настройки».
// Новый параметр = одна строка здесь. Менять код загрузки не нужно.

export type FieldKind = 'text' | 'integer' | 'boolean' | 'choice' | 'list';

export interface FieldSpec {
  kind: FieldKind;
  default: unknown;
  description: string;
  min?: number;
  max?: number;
  choices?: string[];
  /** Секрет: в интерфейсе и журналах показывается замаскированным. */
  secret?: boolean;
  /** Для изменения параметра нужен перезапуск панели. */
  restart?: boolean;
}

export interface SectionSpec {
  title: string;
  fields: Record<string, FieldSpec>;
}

// Небольшие «конструкторы» — чтобы схема читалась как таблица, а не как россыпь объектов.
const text = (def: string, description: string, extra: Partial<FieldSpec> = {}): FieldSpec => ({ kind: 'text', default: def, description, ...extra });
const integer = (def: number, min: number, max: number, description: string, extra: Partial<FieldSpec> = {}): FieldSpec => ({ kind: 'integer', default: def, min, max, description, ...extra });
const boolean = (def: boolean, description: string, extra: Partial<FieldSpec> = {}): FieldSpec => ({ kind: 'boolean', default: def, description, ...extra });
const choice = (def: string, choices: string[], description: string, extra: Partial<FieldSpec> = {}): FieldSpec => ({ kind: 'choice', default: def, choices, description, ...extra });
const list = (def: string[], description: string, extra: Partial<FieldSpec> = {}): FieldSpec => ({ kind: 'list', default: def, description, ...extra });

export const SCHEMA: Record<string, SectionSpec> = {
  server: {
    title: 'Сервер панели',
    fields: {
      host: text('127.0.0.1', 'Адрес, на котором слушает панель. 127.0.0.1 — только этот компьютер (безопасно за nginx/Caddy), 0.0.0.0 — все сетевые карты.', { restart: true }),
      port: integer(80, 1, 65535, 'Порт панели. На Linux порты ниже 1024 требуют прав — удобнее порт 3000 и nginx/Caddy перед панелью.', { restart: true }),
      trustProxy: integer(0, 0, 10, 'Сколько прокси (nginx, Caddy) стоит перед панелью. Нужно, чтобы видеть настоящие IP посетителей. 0 — панель открыта напрямую.', { restart: true }),
      publicUrl: text('', 'Внешний адрес панели, например https://panel.example.com. Нужен для проверки источника запросов (защита от CSRF). Пусто — проверяется совпадение с заголовком Host.'),
      allowedOrigins: list([], 'Дополнительные адреса сайтов, которым разрешено обращаться к панели из браузера (обычно не нужно).'),
    },
  },
  agent: {
    title: 'Режим агента (управление этим компьютером из другой панели)',
    fields: {
      enabled: boolean(false, 'Включить режим агента: этот компьютер сможет подключаться к главной панели.', { restart: true }),
      onlyMode: boolean(false, 'Только агент: без веб-интерфейса и входа по паролю. Остаётся лишь «точка управления» для главной панели.', { restart: true }),
      name: text('', 'Имя компьютера в списке серверов. Пусто — имя компьютера в сети.'),
      id: text('', 'Постоянный идентификатор агента. Создаётся автоматически, менять не нужно.'),
      token: text('', 'Секретный ключ агента. Создаётся автоматически при первом запуске режима агента. Никому не сообщайте.', { secret: true }),
      announce: boolean(true, 'Сообщать о себе в локальной сети (автопоиск). На публичных серверах лучше выключить.', { restart: true }),
    },
  },
  servers: {
    title: 'Подключённые серверы (эта панель управляет агентами)',
    fields: {
      discovery: boolean(true, 'Искать агентов в локальной сети автоматически (UDP-рассылка).', { restart: true }),
      discoveryPort: integer(41234, 1024, 65535, 'UDP-порт автопоиска. Должен совпадать на панели и на агентах.', { restart: true }),
    },
  },
  security: {
    title: 'Безопасность',
    fields: {
      sessionHours: integer(12, 1, 720, 'Сколько часов действует вход. Потом нужно войти заново.'),
      cookieSecure: choice('auto', ['auto', 'always', 'never'], 'Флаг Secure у cookie входа. auto — включается, если панель открыта по HTTPS. На публичном сервере используйте HTTPS.'),
      loginMaxFailsPerIp: integer(15, 3, 1000, 'Сколько неверных паролей подряд допускается с одного IP.'),
      loginMaxFailsPerUser: integer(10, 3, 1000, 'Сколько неверных паролей подряд допускается для одного логина.'),
      loginWindowMinutes: integer(10, 1, 1440, 'Окно подсчёта неверных попыток и время блокировки (минуты).'),
      minPasswordLength: integer(8, 8, 128, 'Минимальная длина пароля.'),
      wsTicketSeconds: integer(30, 5, 300, 'Сколько секунд действует одноразовый билет для подключения WebSocket.'),
      downloadTicketMinutes: integer(15, 1, 240, 'Сколько минут действует ссылка на скачивание.'),
      allowExternalLinks: boolean(false, 'Разрешить символические ссылки, ведущие за пределы выбранной папки. Опасно, по умолчанию выключено.'),
    },
  },
  storage: {
    title: 'Папки',
    fields: {
      dataDir: text('./data', 'Где хранится база данных панели.', { restart: true }),
      fileRoot: text('./servers', 'Хранилище проектов (то, что показывает раздел «Файлы» по умолчанию).', { restart: true }),
      backupRoot: text('./storage/backups', 'Резервные копии приложений.', { restart: true }),
      logRoot: text('./storage/logs', 'Логи приложений.', { restart: true }),
      uploadRoot: text('./storage/uploads', 'Служебные данные незавершённых загрузок.', { restart: true }),
    },
  },
  limits: {
    title: 'Лимиты файлов',
    fields: {
      maxFileGb: integer(500, 1, 100000, 'Максимальный размер одного загружаемого файла (ГБ).'),
      uploadChunkMb: integer(16, 1, 64, 'Размер одной части при загрузке (МБ). Больше — быстрее на хорошей связи, меньше — устойчивее на плохой.'),
      minFreeDiskMb: integer(256, 0, 1000000, 'Сколько свободного места (МБ) должно остаться на диске после загрузки.'),
      uploadSessionHours: integer(48, 1, 720, 'Сколько часов хранить недозагруженный файл, чтобы можно было продолжить.'),
      maxActiveUploads: integer(8, 1, 100, 'Одновременных незавершённых загрузок на пользователя.'),
      maxZipItems: integer(2000, 1, 100000, 'Максимум элементов в одном ZIP-скачивании.'),
      maxExtractGb: integer(20, 1, 100000, 'Максимальный размер распаковки архива (защита от «архивных бомб»), ГБ.'),
      maxExtractFiles: integer(300000, 100, 100000000, 'Максимальное число файлов при распаковке архива.'),
      externalExtractors: boolean(true, 'Разрешить распаковку 7z и RAR внешней программой (7-Zip или unrar), если она установлена. ZIP и TAR распаковываются встроенными средствами всегда.'),
      textEditMaxMb: integer(2, 1, 100, 'Максимальный размер текстового файла для встроенного редактора (МБ).'),
    },
  },
  timeouts: {
    title: 'Таймауты',
    fields: {
      requestMinutes: integer(20, 1, 600, 'Максимальное время получения одного запроса, в том числе одной части файла (минуты).', { restart: true }),
      idleMinutes: integer(20, 1, 600, 'Соединение без единого байта дольше этого времени закрывается (минуты).', { restart: true }),
      headersSeconds: integer(60, 5, 600, 'Время на получение заголовков запроса (секунды).', { restart: true }),
      keepAliveSeconds: integer(65, 5, 600, 'Сколько держать свободное соединение (секунды). Больше, чем у типичных прокси (60 с).', { restart: true }),
      uploadStallSeconds: integer(60, 5, 3600, 'Если байты загрузки не приходят столько секунд — часть считается оборванной.'),
      proxyIdleMinutes: integer(20, 1, 600, 'Сколько минут ждать ответа удалённого агента при долгих операциях.'),
      agentPingSeconds: integer(10, 2, 300, 'Как часто проверять связь с агентами (секунды).'),
      agentReconnectMaxSeconds: integer(30, 2, 600, 'Максимальная пауза между попытками переподключения к агенту (секунды).'),
    },
  },
  websocket: {
    title: 'WebSocket (консоль и события в реальном времени)',
    fields: {
      maxPayloadKb: integer(256, 1, 65536, 'Максимальный размер одного сообщения (КБ).', { restart: true }),
      heartbeatSeconds: integer(25, 5, 300, 'Как часто проверять, что вкладка браузера ещё на связи (секунды).', { restart: true }),
      maxConnectionsPerUser: integer(10, 1, 1000, 'Сколько одновременных подключений может держать один пользователь.'),
      sessionRecheckSeconds: integer(5, 1, 300, 'Как часто перепроверять, что вход и права пользователя действуют. Если вас вышли из системы или отняли право — подключение закроется не позже чем через столько секунд.'),
    },
  },
  logging: {
    title: 'Журнал панели',
    fields: {
      level: choice('info', ['debug', 'info', 'warn', 'error'], 'Подробность журнала панели.'),
      directory: text('./storage/panel-logs', 'Папка журналов самой панели.', { restart: true }),
      maxFileMb: integer(10, 1, 1000, 'Размер одного файла журнала (МБ), после чего начинается новый.'),
      keepFiles: integer(5, 1, 100, 'Сколько файлов журнала хранить.'),
      appLogMaxMb: integer(10, 1, 1000, 'Размер лог-файла одного приложения (МБ) до ротации.'),
    },
  },
  backups: {
    title: 'Резервные копии самой панели (база данных и config.json)',
    fields: {
      enabled: boolean(true, 'Автоматически копировать базу данных и config.json.'),
      intervalHours: integer(24, 1, 720, 'Как часто делать копию (часы).'),
      keep: integer(14, 1, 1000, 'Сколько копий хранить.'),
      compressionLevel: integer(1, 0, 9, 'Сжатие резервных копий приложений: 0 — без сжатия (быстрее всего; игровые миры почти не сжимаются), 1 — быстрое, 9 — максимальное (медленно).'),
      directory: text('./storage/panel-backups', 'Куда складывать копии панели.'),
    },
  },
  extensions: {
    title: 'Расширения',
    fields: {
      enabled: list(['minecraft'], 'Какие расширения включены. Встроенное «minecraft» (раздел «Игроки» у Minecraft-проектов) включено по умолчанию и работает всегда; сюда добавляются только расширения-папки из extensions/.', { restart: true }),
    },
  },
  notifications: {
    title: 'Уведомления',
    fields: {
      discordWebhookUrl: text('', 'Адрес Discord Webhook. Пусто — не отправлять.', { secret: true }),
      telegramBotToken: text('', 'Токен Telegram-бота. Пусто — не отправлять.', { secret: true }),
      telegramChatId: text('', 'Идентификатор чата Telegram, куда писать.'),
      onAppCrash: boolean(true, 'Сообщать, когда приложение завершилось неожиданно.'),
      onAppStart: boolean(false, 'Сообщать о запуске приложений.'),
      onAgentLost: boolean(true, 'Сообщать о потере связи с сервером-агентом.'),
      discordAppsMode: choice('all', ['all', 'selected'], 'Для каких приложений слать уведомления в Discord: all — для всех, selected — только для выбранных.'),
      discordAllowedApps: list([], 'Список ID приложений для уведомлений в Discord при режиме selected.'),
      telegramAppsMode: choice('all', ['all', 'selected'], 'Для каких приложений слать уведомления в Telegram: all — для всех, selected — только для выбранных.'),
      telegramAllowedApps: list([], 'Список ID приложений для уведомлений в Telegram при режиме selected.'),
    },
  },
};

/** Версия формата config.json. Повышается, когда структура меняется несовместимо. */
export const CONFIG_VERSION = 1;

/** Все секретные поля в виде списка путей: ['agent.token', ...]. */
export function secretPaths(): string[] {
  const result: string[] = [];
  for (const [section, spec] of Object.entries(SCHEMA)) {
    for (const [field, fieldSpec] of Object.entries(spec.fields)) {
      if (fieldSpec.secret) result.push(`${section}.${field}`);
    }
  }
  return result;
}