// Чтение и запись PNG — для голов скинов Minecraft. Скины приходят от Mojang в том виде, в каком их загрузил игрок: чаще всего это RGBA 8 бит,
// но встречаются и палитровые (1/2/4/8 бит), серые, 16-битные и «перемежающиеся» (Adam7) файлы, поэтому читаются все варианты PNG.
// Библиотека для этого не нужна.

import zlib from 'node:zlib';

export interface Image { width: number; height: number; /** RGBA, по 4 байта на точку */ data: Buffer }

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PIXELS = 4096 * 4096;
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
/** Проходы Adam7: начало по x, начало по y, шаг по x, шаг по y. */
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

/** Снимает фильтр PNG с одной строки (на месте). previous — уже готовая предыдущая строка. */
function unfilter(line: Buffer, previous: Buffer, filter: number, step: number): void {
  if (filter > 4) throw new Error('PNG: неизвестный фильтр');
  for (let i = 0; i < line.length; i++) {
    const left = i >= step ? line[i - step] : 0, up = previous[i], upLeft = i >= step ? previous[i - step] : 0;
    let predicted = 0;
    if (filter === 1) predicted = left; else if (filter === 2) predicted = up; else if (filter === 3) predicted = (left + up) >> 1;
    else if (filter === 4) { const p = left + up - upLeft; const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft); predicted = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft; }
    line[i] = (line[i] + predicted) & 255;
  }
}

export function decodePng(file: Buffer): Image {
  if (file.length < 33 || !file.subarray(0, 8).equals(SIGNATURE)) throw new Error('Это не PNG');
  let width = 0, height = 0, depth = 0, colorType = 0, interlace = 0;
  let palette: Buffer | null = null, transparency: Buffer | null = null;
  const parts: Buffer[] = [];
  for (let offset = 8; offset + 12 <= file.length;) {
    const length = file.readUInt32BE(offset);
    const type = file.toString('latin1', offset + 4, offset + 8);
    const body = file.subarray(offset + 8, offset + 8 + length);
    if (body.length !== length) throw new Error('PNG обрезан');
    if (type === 'IHDR') { width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]; colorType = body[9]; interlace = body[12]; }
    else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') transparency = body;
    else if (type === 'IDAT') parts.push(body);
    else if (type === 'IEND') break;
    offset += 12 + length;
  }
  if (!width || !height || width * height > MAX_PIXELS) throw new Error('Недопустимый размер PNG');
  const channels = CHANNELS[colorType];
  if (!channels) throw new Error('Неизвестный тип PNG');
  if (!DEPTHS[colorType].includes(depth)) throw new Error('PNG: недопустимая глубина цвета');
  if (interlace !== 0 && interlace !== 1) throw new Error('PNG: неизвестный способ перемежения');
  if (colorType === 3 && !palette) throw new Error('PNG: нет палитры');

  const bitsPerPixel = channels * depth, step = Math.max(1, bitsPerPixel >> 3), maxValue = (1 << depth) - 1;
  const passes = interlace ? ADAM7 : [[0, 0, 1, 1]];
  const sizeOf = (x0: number, y0: number, dx: number, dy: number) => [Math.ceil((width - x0) / dx), Math.ceil((height - y0) / dy)];
  let expected = 0;
  for (const [x0, y0, dx, dy] of passes) { const [pw, ph] = sizeOf(x0, y0, dx, dy); if (pw > 0 && ph > 0) expected += ph * (1 + Math.ceil(pw * bitsPerPixel / 8)); }
  const raw = zlib.inflateSync(Buffer.concat(parts), { maxOutputLength: expected + 1024 });
  if (raw.length < expected) throw new Error('PNG повреждён');

  // Цвет «прозрачной» точки (tRNS) для серых и полноцветных PNG хранится в тех же единицах, что и сами точки
  const trnsGray = colorType === 0 && transparency && transparency.length >= 2 ? transparency.readUInt16BE(0) : -1;
  const trnsRgb = colorType === 2 && transparency && transparency.length >= 6 ? [transparency.readUInt16BE(0), transparency.readUInt16BE(2), transparency.readUInt16BE(4)] : null;
  const to8 = (value: number) => (depth === 8 ? value : depth === 16 ? value >> 8 : Math.round(value * 255 / maxValue));

  const rgba = Buffer.alloc(width * height * 4);
  let offset = 0;
  for (const [x0, y0, dx, dy] of passes) {
    const [pw, ph] = sizeOf(x0, y0, dx, dy);
    if (pw <= 0 || ph <= 0) continue;
    const rowBytes = Math.ceil(pw * bitsPerPixel / 8);
    let previous = Buffer.alloc(rowBytes);
    for (let row = 0; row < ph; row++) {
      const filter = raw[offset++];
      const line = Buffer.from(raw.subarray(offset, offset + rowBytes));
      offset += rowBytes;
      unfilter(line, previous, filter, step);
      const sample = (index: number): number => {
        if (depth === 8) return line[index];
        if (depth === 16) return (line[index * 2] << 8) | line[index * 2 + 1];
        const bit = index * depth;
        return (line[bit >> 3] >> (8 - depth - (bit & 7))) & maxValue;
      };
      for (let col = 0; col < pw; col++) {
        const base = col * channels;
        let r: number, g: number, b: number, a = 255;
        if (colorType === 6) { r = to8(sample(base)); g = to8(sample(base + 1)); b = to8(sample(base + 2)); a = to8(sample(base + 3)); }
        else if (colorType === 2) {
          const [rr, gg, bb] = [sample(base), sample(base + 1), sample(base + 2)];
          r = to8(rr); g = to8(gg); b = to8(bb);
          if (trnsRgb && rr === trnsRgb[0] && gg === trnsRgb[1] && bb === trnsRgb[2]) a = 0;
        } else if (colorType === 3) {
          const index = sample(base);
          if (index * 3 + 2 >= palette!.length) throw new Error('PNG: нет цвета палитры');
          r = palette![index * 3]; g = palette![index * 3 + 1]; b = palette![index * 3 + 2];
          a = transparency && index < transparency.length ? transparency[index] : 255;
        } else if (colorType === 4) { r = g = b = to8(sample(base)); a = to8(sample(base + 1)); }
        else { const gray = sample(base); r = g = b = to8(gray); if (gray === trnsGray) a = 0; }
        const target = ((y0 + row * dy) * width + x0 + col * dx) * 4;
        rgba[target] = r; rgba[target + 1] = g; rgba[target + 2] = b; rgba[target + 3] = a;
      }
      previous = line;
    }
  }
  return { width, height, data: rgba };
}

const CRC_TABLE = (() => { const table = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; } return table; })();
const crc32 = (buffer: Buffer): number => { let c = 0xffffffff; for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

export function encodePng(image: Image): Buffer {
  const chunk = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0); header.writeUInt32BE(image.height, 4); header[8] = 8; header[9] = 6;
  const stride = image.width * 4;
  const raw = Buffer.alloc((stride + 1) * image.height);
  for (let y = 0; y < image.height; y++) image.data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** Голова из скина: лицо 8×8 (с точки 8,8) и поверх — «шапка» (с точки 40,8); увеличение в целое число раз без сглаживания. */
export function renderHead(skin: Image, scale: number): Image {
  if (skin.width < 64 || skin.height < 16) throw new Error('Скин слишком мал');
  const unit = skin.width / 64; // скины HD (128×128 и больше) — те же координаты, умноженные на unit
  const size = 8 * scale;
  const out = Buffer.alloc(size * size * 4);
  const pixel = (x: number, y: number) => { const index = (Math.floor(y * unit) * skin.width + Math.floor(x * unit)) * 4; return [skin.data[index], skin.data[index + 1], skin.data[index + 2], skin.data[index + 3]]; };
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const sx = Math.floor(x / scale), sy = Math.floor(y / scale);
    const face = pixel(8 + sx, 8 + sy), hat = pixel(40 + sx, 8 + sy);
    const alpha = hat[3] / 255;
    const target = (y * size + x) * 4;
    for (let c = 0; c < 3; c++) out[target + c] = Math.round(hat[c] * alpha + face[c] * (1 - alpha));
    out[target + 3] = 255;
  }
  return { width: size, height: size, data: out };
}
