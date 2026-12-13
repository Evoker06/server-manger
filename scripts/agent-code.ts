// Код подключения для агента без интерфейса (режим «только агент»): запрашивает новый код у запущенного агента на этом же компьютере.
//   npm run agent-code
import path from 'node:path';
import { loadConfig } from '../src/server/config/config-store.ts';

const config = loadConfig(path.join(process.cwd(), 'config.json')).config;
if (!config.agent.enabled) { console.error('Режим агента выключен: в config.json задайте agent.enabled = true и перезапустите панель.'); process.exit(1); }
try {
  const response = await fetch(`http://127.0.0.1:${config.server.port}/agent/v2/code`, { method: 'POST', signal: AbortSignal.timeout(4000) });
  const data = await response.json() as { code?: string; expiresAt?: number; addresses?: string[]; error?: { message?: string } };
  if (!response.ok || !data.code) { console.error(data.error?.message ?? `Агент ответил кодом ${response.status}`); process.exit(1); }
  for (const address of data.addresses ?? []) console.log(`Строка подключения: ${address}#${data.code}`);
  console.log(`Код подключения: ${data.code}\nДействует до ${new Date(data.expiresAt ?? 0).toLocaleString('ru-RU')}. Введите его в главной панели: «Серверы» → «Подключить сервер».`);
} catch (error) {
  console.error(`Не удалось связаться с агентом (порт ${config.server.port}): ${(error as Error).message}\nЗапущен ли он? Команда: npm start`);
  process.exit(1);
}
