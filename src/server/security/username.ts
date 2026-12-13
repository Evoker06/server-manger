// Правила логина — одни и те же при создании пользователя и при смене своего логина в профиле.

export const USERNAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{1,63}$/u;
export const USERNAME_RULE = 'Логин: от 2 до 64 символов — буквы, цифры, точка, дефис и подчёркивание, начинается с буквы или цифры';

/** Логин без пробелов по краям, если он подходит под правила; иначе null. */
export function normalizeUsername(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return USERNAME_PATTERN.test(trimmed) ? trimmed : null;
}
