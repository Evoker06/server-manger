// Точка входа:  node src/server/main.ts
// Запускает панель, показывает пароль первого администратора и корректно завершается по Ctrl+C / остановке службы.
import { createPanel } from './bootstrap.ts';
import { ConfigError } from './common/errors.ts';

const root = process.env.SM_ROOT || process.cwd();

async function main(): Promise<void> {
  let panel;
  let requestRestart: () => void = () => {};
  try {
    // SM_SUPERVISED=1 задают файлы службы (systemd, WinSW): они поднимут панель заново после выхода с кодом 75
    panel = await createPanel({ root, supervised: process.env.SM_SUPERVISED === '1', onRestart: () => requestRestart() });
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  for (const backup of panel.configLoad.backups) console.log(`Копия настроек: ${backup}`);
  for (const warning of [...panel.configLoad.warnings, ...panel.notices]) console.warn(`Внимание: ${warning}`);

  let address;
  try {
    address = await panel.start();
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }

  if (panel.initialAdmin.created) {
    console.log('==================================================================');
    console.log(' Создан первый администратор.');
    console.log(`   Логин:  ${panel.initialAdmin.username}`);
    console.log(`   Пароль: ${panel.initialAdmin.password}`);
    console.log(' Запишите пароль: он показывается ОДИН раз. При первом входе панель');
    console.log(' попросит заменить его на свой.');
    console.log('==================================================================');
  }
  console.log(`Панель запущена: http://${address.host}:${address.port}`);

  // Корректное завершение: дожидаемся текущих запросов, закрываем базу, выходим с кодом 0
  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Получен сигнал ${signal}, завершаю работу…`);
    try { await panel.stop(); } catch (error) { console.error('Ошибка при остановке:', error); }
    process.exit(exitCode);
  };
  requestRestart = () => void shutdown('перезапуск из интерфейса', 75);
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // На Windows сигнала SIGTERM нет: остановка процесса извне обрывает его мгновенно, без закрытия базы и соединений.
  // Поэтому есть второй способ мягкой остановки — сообщение родительского процесса (его используют тесты и будущая служба-обёртка).
  process.on('message', (message: unknown) => {
    if (message && typeof message === 'object' && (message as { type?: string }).type === 'shutdown') void shutdown('IPC');
  });

  // Необработанная ошибка = состояние программы неизвестно. Старая версия «глотала» такие ошибки и продолжала работать.
  // Теперь ошибка записывается и процесс завершается с кодом 1: служба (systemd / Windows) запустит панель заново в чистом состоянии.
  process.on('uncaughtException', error => {
    console.error('Необработанная ошибка, панель будет перезапущена:', error);
    process.exit(1);
  });
  process.on('unhandledRejection', reason => {
    console.error('Необработанное отклонение промиса, панель будет перезапущена:', reason);
    process.exit(1);
  });
}

main().catch(error => {
  console.error('Не удалось запустить панель:', error);
  process.exit(1);
});
