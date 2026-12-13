// Проверка данных запроса. Каждая функция либо возвращает чистое значение, либо бросает понятную ошибку 400.
// Намеренно простые функции вместо большой библиотеки: схем в панели немного, и их легко прочитать.

import { UserError } from '../common/errors.ts';

const bad = (message: string): never => { throw new UserError(message, 400, 'invalid_request'); };

export function asObject(value: unknown, label = 'Запрос'): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return bad(`${label}: ожидается объект { … }`);
  return value as Record<string, unknown>;
}

export function requiredString(source: Record<string, unknown>, key: string, options: { max?: number; label?: string } = {}): string {
  const label = options.label ?? key;
  const value = source[key];
  if (typeof value !== 'string') return bad(`Поле «${label}» обязательно и должно быть текстом`);
  if (value.length > (options.max ?? 4096)) return bad(`Поле «${label}» слишком длинное`);
  return value;
}

export function stringList(source: Record<string, unknown>, key: string, options: { max: number; maxLength?: number; label?: string }): string[] {
  const label = options.label ?? key;
  const value = source[key];
  if (!Array.isArray(value)) return bad(`Поле «${label}» должно быть списком`);
  if (value.length > options.max) return bad(`В поле «${label}» не больше ${options.max} элементов`);
  for (const item of value) {
    if (typeof item !== 'string' || item.length > (options.maxLength ?? 4096)) return bad(`Поле «${label}»: каждый элемент — текст не длиннее ${options.maxLength ?? 4096} символов`);
  }
  return value as string[];
}

export function optionalIntList(source: Record<string, unknown>, key: string, options: { max: number }): number[] {
  const value = source[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > options.max || !value.every(item => Number.isInteger(item))) return bad(`Поле «${key}» должно быть списком целых чисел (не больше ${options.max})`);
  return value as number[];
}

export function optionalChoice<T extends string>(source: Record<string, unknown>, key: string, choices: readonly T[]): T | undefined {
  const value = source[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !(choices as readonly string[]).includes(value)) return bad(`Поле «${key}»: допустимо только ${choices.join(', ')}`);
  return value as T;
}

/** Область файловой операции: { app: 5 } или { disk: "D:\\" } или пусто. */
export function optionalScope(source: Record<string, unknown>, key = 'scope'): { app?: number; disk?: string } | undefined {
  const value = source[key];
  if (value === undefined || value === null) return undefined;
  const scope = asObject(value, `Поле «${key}»`);
  const result: { app?: number; disk?: string } = {};
  if (scope.app !== undefined) {
    if (!Number.isInteger(scope.app)) return bad(`Поле «${key}.app»: ожидается номер приложения`);
    result.app = scope.app as number;
  }
  if (scope.disk !== undefined) {
    if (typeof scope.disk !== 'string' || scope.disk.length > 260) return bad(`Поле «${key}.disk» некорректно`);
    result.disk = scope.disk;
  }
  return result;
}
