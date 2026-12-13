// Сервер WebSocket на встроенных средствах Node.js: рукопожатие, соединения, проверка связи.
//
// Порядок отклонения подключения (каждый шаг — отдельный HTTP-ответ, соединение закрывается):
//   путь → метод и заголовки (400/426) → источник запроса, защита от чужих сайтов (403) → билет и права (401) → принято (101).
// Проверка источника идёт ДО погашения билета: чужой сайт не может «сжечь» чужой билет.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import { OPCODE, FrameParser, WsProtocolError, encodeClose, encodeFrame, isValidCloseCode } from './frame.ts';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface WsConnectionOptions {
  maxPayloadBytes: number;
  heartbeatMs: number;
  /** Если клиент не успевает читать и в очереди накопилось больше, соединение обрывается (защита памяти панели). */
  maxBufferedBytes: number;
  maxMessagesPerSecond: number;
}

/** Одно соединение. События: 'message' (текст), 'close' ({ code, reason }). */
export class WsConnection extends EventEmitter {
  private socket: Socket;
  private parser: FrameParser;
  private opts: WsConnectionOptions;
  private state: 'open' | 'closing' | 'closed' = 'open';
  private alive = true;
  private failed = false;
  private heartbeat: NodeJS.Timeout;
  private closeTimer: NodeJS.Timeout | null = null;
  private windowStart = 0;
  private windowCount = 0;
  private closeCode = 1006;
  private closeReason = '';
  private decoder = new TextDecoder('utf-8', { fatal: true });

  constructor(socket: Socket, head: Buffer, options: WsConnectionOptions) {
    super();
    this.socket = socket;
    this.opts = options;
    this.parser = new FrameParser(options.maxPayloadBytes);

    socket.on('data', chunk => this.onData(chunk as Buffer));
    socket.on('error', () => { /* ошибка сокета всегда сопровождается 'close' — отдельной реакции не нужно */ });
    // У сокетов HTTP-сервера Node включён allowHalfOpen: когда клиент закрыл свою сторону (FIN), наша сторона остаётся открытой,
    // пока мы сами её не закроем. Без этой строки соединения, оборванные клиентом без кадра закрытия, копились бы бесконечно.
    socket.on('end', () => { socket.end(); });
    socket.on('close', () => this.onSocketClosed());
    this.heartbeat = setInterval(() => this.beat(), options.heartbeatMs);
    this.heartbeat.unref();
    if (head.length) this.onData(head);
  }

  get isOpen(): boolean { return this.state === 'open'; }

  /** Отправляет текст. false — отправить не удалось (соединение закрыто или клиент слишком медленный). */
  sendText(text: string): boolean {
    if (this.state !== 'open' || this.socket.destroyed) return false;
    if (this.socket.writableLength > this.opts.maxBufferedBytes) { this.terminate(); return false; }
    this.socket.write(encodeFrame(OPCODE.TEXT, Buffer.from(text, 'utf8')));
    return true;
  }

  /** Вежливое закрытие: отправляем кадр закрытия и даём клиенту короткое время ответить. */
  close(code = 1000, reason = ''): void {
    if (this.state !== 'open') return;
    this.state = 'closing';
    this.closeCode = code;
    this.closeReason = reason;
    try { this.socket.write(encodeClose(code, reason)); } catch { /* сокет уже недоступен */ }
    this.closeTimer = setTimeout(() => this.socket.destroy(), 2000);
    this.closeTimer.unref();
  }

  /** Немедленный обрыв, без рукопожатия закрытия. */
  terminate(): void {
    this.socket.destroy();
  }

  private fail(code: number, reason: string): void {
    this.failed = true; // дальше входящие данные не разбираем: поток после нарушения протокола ненадёжен
    this.close(code, reason);
  }

  private beat(): void {
    if (!this.alive) { this.terminate(); return; } // не ответил на предыдущую проверку — считаем соединение мёртвым
    this.alive = false;
    try { this.socket.write(encodeFrame(OPCODE.PING)); } catch { /* закроется само */ }
  }

  private onData(chunk: Buffer): void {
    if (this.failed || this.state === 'closed') return;
    this.alive = true;
    try {
      for (const frame of this.parser.push(chunk)) {
        this.onFrame(frame.opcode, frame.payload);
        if (this.failed || (this.state as string) === 'closed') return;
      }
    } catch (error) {
      if (error instanceof WsProtocolError) this.fail(error.code, error.message);
      else this.fail(1011, 'Внутренняя ошибка'); // что бы ни случилось, исключение наружу не выходит
    }
  }

  private onFrame(opcode: number, payload: Buffer): void {
    if (opcode === OPCODE.PING) { this.socket.write(encodeFrame(OPCODE.PONG, payload)); return; }
    if (opcode === OPCODE.PONG) return;

    if (opcode === OPCODE.CLOSE) {
      let code = 1005;
      if (payload.length === 1) throw new WsProtocolError(1002, 'Некорректный кадр закрытия');
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        if (!isValidCloseCode(code)) throw new WsProtocolError(1002, 'Недопустимый код закрытия');
      }
      if (this.state === 'open') {
        this.closeCode = code === 1005 ? 1000 : code;
        this.state = 'closing';
        try { this.socket.write(encodeClose(code === 1005 ? 1000 : code)); } catch { /* уже закрыт */ }
      }
      this.socket.end();
      return;
    }

    // Текстовое сообщение. Лимит частоты: клиент, засыпающий панель сообщениями, отключается.
    const now = Date.now();
    if (now - this.windowStart >= 1000) { this.windowStart = now; this.windowCount = 0; }
    if (++this.windowCount > this.opts.maxMessagesPerSecond) throw new WsProtocolError(1008, 'Слишком много сообщений');
    let text: string;
    try { text = this.decoder.decode(payload); } catch { throw new WsProtocolError(1007, 'Некорректный UTF-8'); }
    if (this.state === 'open') this.emit('message', text);
  }

  private onSocketClosed(): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    clearInterval(this.heartbeat);
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.emit('close', { code: this.closeCode, reason: this.closeReason });
  }
}

export interface AttachOptions<T> {
  path: string;
  connection: WsConnectionOptions;
  /** null — источник допустим, иначе текст причины отказа (403). */
  checkOrigin(request: IncomingMessage): string | null;
  /** Проверка билета и прав. null — отказ (401). */
  authorize(request: IncomingMessage, url: URL): T | null | Promise<T | null>;
  onConnection(connection: WsConnection, context: T): void;
}

function reject(socket: Socket, status: number, text: string): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function attachWebSocket<T>(server: Server, options: AttachOptions<T>) {
  const connections = new Set<WsConnection>();

  server.on('upgrade', (request: IncomingMessage, rawSocket, head: Buffer) => {
    const socket = rawSocket as Socket;
    socket.on('error', () => { /* обрыв во время рукопожатия не должен попасть в необработанные ошибки */ });

    void (async () => {
      let url: URL;
      try { url = new URL(request.url ?? '/', 'http://panel.local'); } catch { return reject(socket, 400, 'Bad Request'); }
      if (url.pathname !== options.path) return reject(socket, 404, 'Not Found');

      const upgrade = String(request.headers.upgrade ?? '').toLowerCase();
      const connection = String(request.headers.connection ?? '').toLowerCase();
      const key = String(request.headers['sec-websocket-key'] ?? '');
      if (request.method !== 'GET' || upgrade !== 'websocket' || !connection.split(',').map(part => part.trim()).includes('upgrade')) return reject(socket, 400, 'Bad Request');
      if (request.headers['sec-websocket-version'] !== '13') return reject(socket, 426, 'Upgrade Required');
      if (key.length !== 24 || Buffer.from(key, 'base64').length !== 16) return reject(socket, 400, 'Bad Request');

      const originProblem = options.checkOrigin(request);
      if (originProblem) return reject(socket, 403, 'Forbidden');

      let context: T | null;
      try { context = await options.authorize(request, url); } catch { return reject(socket, 500, 'Internal Server Error'); }
      if (!context) return reject(socket, 401, 'Unauthorized');
      if (socket.destroyed) return;

      const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.setNoDelay(true);
      socket.setTimeout(0);

      const ws = new WsConnection(socket, head, options.connection);
      connections.add(ws);
      ws.once('close', () => connections.delete(ws));
      options.onConnection(ws, context);
    })();
  });

  return {
    get connectionCount(): number { return connections.size; },
    /** Закрывает все соединения (остановка панели). */
    closeAll(code = 1001, reason = 'Панель останавливается'): void { for (const ws of [...connections]) ws.close(code, reason); },
    /** Обрывает всё немедленно. Нужно при остановке: server.close() ждёт и «апгрейженные» соединения тоже. */
    terminateAll(): void { for (const ws of [...connections]) ws.terminate(); },
  };
}
