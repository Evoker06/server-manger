// Схема базы данных и её версии.
//
// Как это работает: каждая миграция — это номер версии и SQL. При запуске панель смотрит, какие версии уже
// применены (таблица schema_migrations), и выполняет недостающие по порядку. Применённые миграции НИКОГДА
// не редактируются: если нужно изменить таблицу — добавляется новая миграция с новым номером.
// Данные пользователей при этом не удаляются: только добавляются таблицы и столбцы.

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'начальная схема 2.0',
    sql: `
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        perms_json TEXT NOT NULL DEFAULT '',
        must_change_password INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      -- Сессии входа. В базе хранится только SHA-256 от токена: даже утечка базы не даёт готовых токенов.
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        ip TEXT,
        user_agent TEXT
      );
      CREATE INDEX sessions_user ON sessions(user_id);

      -- История входов (успешных и нет): основа для будущего экрана «последние входы» и оповещений.
      CREATE TABLE login_events (
        id INTEGER PRIMARY KEY,
        user_id INTEGER,
        username TEXT NOT NULL,
        ip TEXT,
        success INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE apps (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'auto',
        command TEXT NOT NULL,
        working_dir TEXT NOT NULL,
        runtime TEXT NOT NULL DEFAULT '',
        runtime_path TEXT NOT NULL DEFAULT '',
        stop_command TEXT NOT NULL DEFAULT '',
        env_json TEXT NOT NULL DEFAULT '{}',
        launch_json TEXT NOT NULL DEFAULT '',
        depends_on TEXT NOT NULL DEFAULT '[]',
        ready_delay INTEGER NOT NULL DEFAULT 0,
        auto_start INTEGER NOT NULL DEFAULT 0,
        auto_restart INTEGER NOT NULL DEFAULT 0,
        restart_delay INTEGER NOT NULL DEFAULT 5,
        max_restarts INTEGER NOT NULL DEFAULT 5,
        port INTEGER,
        -- 'ok' — рабочая папка на месте; 'missing' — папку удалили или диск недоступен.
        -- Приложение с 'missing' не удаляется автоматически: пользователь сам решает, что делать.
        working_dir_state TEXT NOT NULL DEFAULT 'ok',
        working_dir_checked_at INTEGER
      );

      CREATE TABLE profiles (
        id INTEGER PRIMARY KEY,
        app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        command TEXT NOT NULL,
        runtime_path TEXT NOT NULL DEFAULT '',
        env_json TEXT NOT NULL DEFAULT '{}',
        note TEXT NOT NULL DEFAULT '',
        launch_json TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        cron TEXT NOT NULL,
        app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        action TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        payload TEXT NOT NULL DEFAULT '',
        keep INTEGER NOT NULL DEFAULT 0,
        last_run TEXT,
        last_status TEXT,
        last_message TEXT
      );

      CREATE TABLE audit (
        id INTEGER PRIMARY KEY,
        username TEXT NOT NULL,
        action TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        ip TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE nodes (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        token TEXT NOT NULL,
        agent_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE user_nodes (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        node TEXT NOT NULL,
        PRIMARY KEY (user_id, node)
      );
    `,
  },
  {
    version: 2,
    name: 'запущенные процессы',
    sql: `
      CREATE TABLE running_apps (
        app_id INTEGER PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
        root_pid INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        members TEXT NOT NULL DEFAULT '[]'
      );
    `,
  },
  {
    version: 3,
    name: 'профили запуска: команда остановки',
    sql: `
      ALTER TABLE profiles ADD COLUMN stop_command TEXT NOT NULL DEFAULT '';
    `,
  },
];
