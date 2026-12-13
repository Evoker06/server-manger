// Создание HTTP-сервера Node.js с таймаутами из настроек.
// Таймауты нужны, чтобы «зависшие» и медленные соединения не копились; значения задаются в config.json → timeouts.
import http from 'node:http';
import type { Config } from '../config/config-store.ts';

const MINUTE = 60_000;
const SECOND = 1000;

export function createHttpServer(handler: http.RequestListener, config: Config): http.Server {
  const server = http.createServer({ highWaterMark: 1024 * 1024 }, handler);
  server.requestTimeout = config.timeouts.requestMinutes * MINUTE;   // максимум на получение одного запроса
  server.headersTimeout = config.timeouts.headersSeconds * SECOND;   // время на заголовки
  server.keepAliveTimeout = config.timeouts.keepAliveSeconds * SECOND;
  server.timeout = config.timeouts.idleMinutes * MINUTE;             // соединение без единого байта закрывается
  return server;
}
