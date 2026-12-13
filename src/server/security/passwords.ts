// Хранение и проверка паролей.
//
// Почему scrypt из самого Node.js, а не bcrypt:
//  - Это встроенный модуль (node:crypto): нет нативных библиотек, которые нужно собирать под каждую версию Node.
//    Именно нативные модули — частая причина падений вида «Assertion failed» при обновлении Node.
//  - Хеширование выполняется в пуле потоков и НЕ блокирует панель. Старая версия использовала bcrypt.compareSync,
//    который на время проверки «замораживал» весь сервер — этим можно было замедлять панель, спамя неверными паролями.
//  - scrypt требует много памяти, поэтому подбор на видеокартах заметно дороже, чем для простых хешей.
//
// Формат хранения:  scrypt$N$r$p$соль$хеш  (все параметры записаны в самой строке, поэтому их можно
// усиливать в будущем: старые хеши продолжат работать и обновятся при следующем входе).

import crypto from 'node:crypto';

const COST = 2 ** 15;          // N: «сколько работы». 32768 ≈ 60–100 мс на обычном процессоре.
const BLOCK_SIZE = 8;          // r
const PARALLELISM = 1;         // p
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
const MEMORY_LIMIT = 128 * 1024 * 1024; // scrypt использует 128·N·r байт = 32 МБ; даём запас

/** Верхний предел длины пароля — защита от попыток «задушить» сервер огромными строками. */
export const MAX_PASSWORD_LENGTH = 256;

/** Самые частые пароли, которые нельзя использовать. Список короткий намеренно: это защита от очевидного, а не от всего. */
const COMMON_PASSWORDS = new Set([
  'admin', 'administrator', 'password', 'password1', 'passw0rd', '12345678', '123456789', '1234567890',
  'qwerty123', 'qwertyui', 'qwerty12', 'admin123', 'admin1234', 'letmein1', 'iloveyou', '11111111', '00000000',
  'minecraft', 'minecraft1', 'serverpass', 'changeme', 'changeme1',
]);

function scryptAsync(password: string, salt: Buffer, cost: number, blockSize: number, parallelism: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password.normalize('NFKC'), salt, KEY_LENGTH, { N: cost, r: blockSize, p: parallelism, maxmem: MEMORY_LIMIT }, (error, key) => {
      if (error) reject(error); else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(SALT_LENGTH);
  const key = await scryptAsync(password, salt, COST, BLOCK_SIZE, PARALLELISM);
  return ['scrypt', COST, BLOCK_SIZE, PARALLELISM, salt.toString('base64'), key.toString('base64')].join('$');
}

interface ParsedHash { cost: number; blockSize: number; parallelism: number; salt: Buffer; key: Buffer }

function parseHash(stored: string): ParsedHash | null {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [cost, blockSize, parallelism] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (![cost, blockSize, parallelism].every(Number.isInteger)) return null;
  // Параметры берутся из базы, но на всякий случай ограничиваем их: повреждённая запись не должна съесть всю память.
  if (cost < 1024 || cost > 2 ** 20 || blockSize < 1 || blockSize > 32 || parallelism < 1 || parallelism > 16) return null;
  const salt = Buffer.from(parts[4], 'base64');
  const key = Buffer.from(parts[5], 'base64');
  if (!salt.length || key.length !== KEY_LENGTH) return null;
  return { cost, blockSize, parallelism, salt, key };
}

export async function verifyScrypt(password: string, stored: string): Promise<boolean> {
  const parsed = parseHash(stored);
  if (!parsed) return false;
  const key = await scryptAsync(password, parsed.salt, parsed.cost, parsed.blockSize, parsed.parallelism);
  return crypto.timingSafeEqual(key, parsed.key); // сравнение за постоянное время: по скорости ответа ничего не угадать
}

/** Хеш нужно пересоздать: параметры устарели или это хеш старой версии панели (bcrypt). */
export function needsRehash(stored: string): boolean {
  const parsed = parseHash(stored);
  return !parsed || parsed.cost < COST || parsed.blockSize < BLOCK_SIZE;
}

export const isLegacyBcryptHash = (stored: string): boolean => /^\$2[aby]\$\d\d\$/.test(stored);

/**
 * Проверка требований к новому паролю. Возвращает текст проблемы или null, если пароль подходит.
 * Правила намеренно простые и понятные человеку: длина, не «админ/пароль/12345678», не равен логину.
 */
export function checkPasswordPolicy(password: string, options: { minLength: number; username?: string }): string | null {
  if (password.length < options.minLength) return `Пароль должен содержать минимум ${options.minLength} символов`;
  if (password.length > MAX_PASSWORD_LENGTH) return `Пароль слишком длинный (максимум ${MAX_PASSWORD_LENGTH} символов)`;
  if (/^(.)\1+$/.test(password)) return 'Пароль не должен состоять из одного повторяющегося символа';
  if (COMMON_PASSWORDS.has(password.toLowerCase())) return 'Этот пароль слишком распространён — придумайте другой';
  if (options.username && password.toLowerCase() === options.username.toLowerCase()) return 'Пароль не должен совпадать с логином';
  return null;
}

/** Функция проверки старого bcrypt-хеша (см. legacy-bcrypt.ts). */
export type LegacyVerifier = (password: string, hash: string) => Promise<boolean>;

export interface PasswordCheck {
  ok: boolean;
  /** После успешного входа хеш в базе нужно заменить на новый (переход с bcrypt или усиление параметров). */
  upgradeTo?: string;
}

export interface PasswordService {
  /** stored === null — пользователя нет. Время ответа при этом такое же, как для неверного пароля. */
  check(password: string, stored: string | null): Promise<PasswordCheck>;
  hash(password: string): Promise<string>;
}

/**
 * legacyVerifier — функция проверки старых bcrypt-хешей (из панели версии 1.x). Подключается только на время
 * миграции: после первого входа каждого пользователя его хеш заменяется на scrypt.
 */
export function createPasswordService(options: { legacyVerifier?: LegacyVerifier } = {}): PasswordService {
  let dummyHash: Promise<string> | null = null;

  return {
    hash: hashPassword,

    async check(password, stored) {
      if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) {
        // Слишком длинный пароль заведомо неверный; всё равно тратим время на фиктивную проверку.
        dummyHash ??= hashPassword('dummy-password-for-timing');
        await verifyScrypt('x', await dummyHash);
        return { ok: false };
      }

      if (stored === null) {
        // Пользователя нет. Если ответить мгновенно, по скорости ответа можно подобрать существующие логины
        // (старая версия панели так и делала). Поэтому выполняем такую же «тяжёлую» проверку впустую.
        dummyHash ??= hashPassword('dummy-password-for-timing');
        await verifyScrypt(password, await dummyHash);
        return { ok: false };
      }

      if (isLegacyBcryptHash(stored)) {
        const matches = options.legacyVerifier ? await options.legacyVerifier(password, stored) : false;
        return matches ? { ok: true, upgradeTo: await hashPassword(password) } : { ok: false };
      }

      const matches = await verifyScrypt(password, stored);
      if (!matches) return { ok: false };
      return needsRehash(stored) ? { ok: true, upgradeTo: await hashPassword(password) } : { ok: true };
    },
  };
}
