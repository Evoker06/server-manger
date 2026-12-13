// Автопоиск агентов в локальной сети (UDP-рассылка). Только удобство: найденный агент всё равно подключается кодом.
//
// Агент раз в 10 секунд рассылает короткое сообщение «я здесь: имя, идентификатор, порт». Главная панель слушает порт и показывает
// найденных, которых ещё нет в списке. Сообщения никому не доверяются: они лишь подставляют адрес в форму подключения, а подпись
// и секрет появляются только после ввода кода. На публичных серверах рассылку лучше выключить (agent.announce = false).

import dgram from 'node:dgram';
import type { Logger } from '../http/http-utils.ts';

export interface Announcement { id: string; name: string; port: number; tls: boolean }
export interface DiscoveredAgent extends Announcement { address: string; lastSeen: number }

const MAGIC = 'server-manager-agent';
const MAX_AGE_MS = 45_000;

export class AgentAnnouncer {
  private socket: dgram.Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private opts: { port: number; address: string; announcement: () => Announcement; logger: Logger };

  constructor(options: { port: number; address?: string; announcement: () => Announcement; logger: Logger }) {
    this.opts = { address: '255.255.255.255', ...options };
  }

  start(everyMs = 10_000): void {
    if (this.socket) return;
    const socket = dgram.createSocket('udp4');
    socket.on('error', error => this.opts.logger.warn(`Рассылка агента: ${error.message}`));
    socket.bind(0, () => {
      try { socket.setBroadcast(true); } catch { /* нет прав на рассылку */ }
      const send = () => {
        const payload = Buffer.from(JSON.stringify({ magic: MAGIC, v: 2, ...this.opts.announcement() }));
        socket.send(payload, this.opts.port, this.opts.address, error => { if (error) this.opts.logger.warn(`Рассылка агента не отправлена: ${error.message}`); });
      };
      send();
      this.timer = setInterval(send, everyMs);
      this.timer.unref();
    });
    this.socket = socket;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try { this.socket?.close(); } catch { /* уже закрыт */ }
    this.socket = null;
  }
}

export class DiscoveryListener {
  private socket: dgram.Socket | null = null;
  private found = new Map<string, DiscoveredAgent>();
  private opts: { port: number; logger: Logger; now: () => number };

  constructor(options: { port: number; logger: Logger; now?: () => number }) { this.opts = { now: Date.now, ...options }; }

  start(): Promise<void> {
    return new Promise(resolve => {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socket.on('error', error => { this.opts.logger.warn(`Автопоиск агентов не работает: ${error.message}`); resolve(); });
      socket.on('message', (message, remote) => this.onMessage(message, remote.address));
      socket.bind(this.opts.port, () => resolve());
      this.socket = socket;
    });
  }

  private onMessage(message: Buffer, address: string): void {
    if (message.length > 1024) return;
    let data: Record<string, unknown>;
    try { data = JSON.parse(message.toString('utf8')); } catch { return; }
    if (data.magic !== MAGIC || data.v !== 2) return;
    const { id, name, port, tls } = data;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id) || typeof name !== 'string' || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return;
    if (this.found.size > 500 && !this.found.has(id)) return; // защита от засорения
    this.found.set(id, { id, name: name.slice(0, 100), port, tls: tls === true, address, lastSeen: this.opts.now() });
  }

  list(exceptIds: Iterable<string> = []): DiscoveredAgent[] {
    const skip = new Set(exceptIds);
    const now = this.opts.now();
    for (const [id, item] of this.found) if (now - item.lastSeen > MAX_AGE_MS) this.found.delete(id);
    return [...this.found.values()].filter(item => !skip.has(item.id)).sort((a, b) => a.name.localeCompare(b.name));
  }

  stop(): void { try { this.socket?.close(); } catch { /* уже закрыт */ } this.socket = null; }
}
