// Кадры протокола WebSocket (RFC 6455): разбор кадров клиента и сборка кадров сервера.
//
// Это намеренно УЖЕ полной спецификации: панели нужны только короткие текстовые JSON-сообщения. Всё остальное отвергается
// с понятным кодом закрытия, а не обрабатывается «на всякий случай» — меньше кода, меньше места для ошибок:
//   - клиентские кадры обязаны быть замаскированы (требование спецификации), иначе 1002;
//   - расширения (сжатие и т.п.) не согласуются, поэтому биты RSV должны быть нулевыми, иначе 1002;
//   - бинарные и дробные (fragmented) сообщения не поддерживаются, 1003;
//   - длина кадра проверяется по заголовку ДО ожидания тела: огромный кадр не успеет занять память, 1009.

export class WsProtocolError extends Error {
  code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = 'WsProtocolError';
    this.code = code;
  }
}

export const OPCODE = { TEXT: 1, BINARY: 2, CLOSE: 8, PING: 9, PONG: 10 } as const;

export interface Frame {
  opcode: number;
  payload: Buffer;
}

/** Кадр сервера → клиент (без маски, всегда последний фрагмент). */
export function encodeFrame(opcode: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

export function encodeClose(code: number, reason = ''): Buffer {
  const text = Buffer.from(reason, 'utf8').subarray(0, 120); // причина по спецификации — не длиннее 123 байт вместе с кодом
  const payload = Buffer.alloc(2 + text.length);
  payload.writeUInt16BE(code, 0);
  text.copy(payload, 2);
  return encodeFrame(OPCODE.CLOSE, payload);
}

/** Допустимые коды закрытия, которые клиент вправе прислать (RFC 6455, п. 7.4). */
export function isValidCloseCode(code: number): boolean {
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1011) || (code >= 3000 && code <= 4999);
}

export class FrameParser {
  private buffer: Buffer = Buffer.alloc(0);
  private maxPayload: number;

  constructor(maxPayloadBytes: number) {
    this.maxPayload = maxPayloadBytes;
  }

  /** Принимает очередную порцию байт, возвращает все полностью пришедшие кадры. При нарушении протокола бросает WsProtocolError. */
  push(chunk: Buffer): Frame[] {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames: Frame[] = [];
    for (;;) {
      const frame = this.next();
      if (!frame) break;
      frames.push(frame);
    }
    return frames;
  }

  private next(): Frame | null {
    const buf = this.buffer;
    if (buf.length < 2) return null;

    const first = buf[0];
    const second = buf[1];
    if (first & 0x70) throw new WsProtocolError(1002, 'Расширения не поддерживаются (RSV)');
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    if ((second & 0x80) === 0) throw new WsProtocolError(1002, 'Кадры клиента должны быть замаскированы');

    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < 4) return null;
      length = buf.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buf.length < 10) return null;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(this.maxPayload)) throw new WsProtocolError(1009, 'Сообщение слишком большое');
      length = Number(big);
      offset = 10;
    }

    // Вид кадра и его размер проверяем сразу по заголовку — до того, как тело придёт
    if (opcode >= 8) {
      if (opcode !== OPCODE.CLOSE && opcode !== OPCODE.PING && opcode !== OPCODE.PONG) throw new WsProtocolError(1002, 'Неизвестный управляющий кадр');
      if (!fin || length > 125) throw new WsProtocolError(1002, 'Некорректный управляющий кадр');
    } else {
      if (opcode === 0 || !fin) throw new WsProtocolError(1003, 'Составные сообщения не поддерживаются');
      if (opcode === OPCODE.BINARY) throw new WsProtocolError(1003, 'Бинарные сообщения не поддерживаются');
      if (opcode !== OPCODE.TEXT) throw new WsProtocolError(1002, 'Неизвестный тип кадра');
    }
    if (length > this.maxPayload) throw new WsProtocolError(1009, 'Сообщение слишком большое');

    const total = offset + 4 + length;
    if (buf.length < total) return null;
    const mask = buf.subarray(offset, offset + 4);
    const payload = Buffer.from(buf.subarray(offset + 4, total)); // копия: исходный буфер будет освобождён
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buffer = buf.subarray(total);
    return { opcode, payload };
  }
}
