// Разбор расписания в формате cron (пять полей): минута час день-месяца месяц день-недели.
//
// Поддерживается: * · */5 · 1-5 · 1-30/5 · списки 1,15,30 · названия месяцев (jan…dec) и дней (mon…sun) ·
// сокращения @hourly @daily @weekly @monthly @yearly. День недели: 0 и 7 — воскресенье.
// Как и в классическом cron: если ограничены И день месяца, И день недели, срабатывает любой из них.
// Время — местное время компьютера, на котором работает панель.

import { UserError } from '../common/errors.ts';

export interface CronSpec {
  source: string;
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  daysRestricted: boolean;
  weekdaysRestricted: boolean;
}

const ALIASES: Record<string, string> = {
  '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *',
};
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const fail = (message: string): never => { throw new UserError(message, 400, 'invalid_cron'); };

function parseField(text: string, label: string, min: number, max: number, names?: string[], nameOffset = 0): Set<number> {
  const values = new Set<number>();
  const toNumber = (raw: string): number => {
    const lower = raw.toLowerCase();
    if (names) { const index = names.indexOf(lower); if (index >= 0) return index + nameOffset; }
    if (!/^\d{1,3}$/.test(raw)) return fail(`Расписание, поле «${label}»: непонятное значение «${raw}»`);
    return Number(raw);
  };
  for (const part of text.split(',')) {
    if (!part) return fail(`Расписание, поле «${label}»: пустой элемент списка`);
    const [rangeText, stepText, extra] = part.split('/');
    if (extra !== undefined) return fail(`Расписание, поле «${label}»: лишний «/» в «${part}»`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d{1,3}$/.test(stepText) || Number(stepText) < 1) return fail(`Расписание, поле «${label}»: шаг «${stepText}» должен быть числом от 1`);
      step = Number(stepText);
    }
    let from: number;
    let to: number;
    if (rangeText === '*') { from = min; to = max; }
    else if (rangeText.includes('-')) {
      const [a, b, more] = rangeText.split('-');
      if (more !== undefined || !a || !b) return fail(`Расписание, поле «${label}»: неверный диапазон «${rangeText}»`);
      from = toNumber(a); to = toNumber(b);
    } else { from = toNumber(rangeText); to = stepText !== undefined ? max : from; }
    if (from < min || to > max) return fail(`Расписание, поле «${label}»: допустимы значения от ${min} до ${max}, а указано «${part}»`);
    if (from > to) return fail(`Расписание, поле «${label}»: диапазон «${rangeText}» задан наоборот`);
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

export function parseCron(expression: unknown): CronSpec {
  if (typeof expression !== 'string') return fail('Расписание должно быть текстом, например «0 4 * * *»');
  const source = expression.trim().replace(/\s+/g, ' ');
  if (source.length > 100) return fail('Расписание слишком длинное');
  const expanded = ALIASES[source.toLowerCase()] ?? source;
  const fields = expanded.split(' ');
  if (fields.length !== 5) return fail('Расписание: нужно пять полей — минута час день месяц день-недели (например «30 3 * * *» — каждый день в 03:30)');
  const weekdays = parseField(fields[4], 'день недели', 0, 7, DAY_NAMES, 0);
  if (weekdays.has(7)) { weekdays.delete(7); weekdays.add(0); }
  return {
    source,
    minutes: parseField(fields[0], 'минута', 0, 59),
    hours: parseField(fields[1], 'час', 0, 23),
    days: parseField(fields[2], 'день месяца', 1, 31),
    months: parseField(fields[3], 'месяц', 1, 12, MONTH_NAMES, 1),
    weekdays,
    daysRestricted: !fields[2].startsWith('*'),
    weekdaysRestricted: !fields[4].startsWith('*'),
  };
}

function dayMatches(spec: CronSpec, date: Date): boolean {
  const dayOk = spec.days.has(date.getDate());
  const weekdayOk = spec.weekdays.has(date.getDay());
  if (spec.daysRestricted && spec.weekdaysRestricted) return dayOk || weekdayOk;
  if (spec.daysRestricted) return dayOk;
  if (spec.weekdaysRestricted) return weekdayOk;
  return true;
}

export function cronMatches(spec: CronSpec, date: Date): boolean {
  return spec.minutes.has(date.getMinutes()) && spec.hours.has(date.getHours()) && spec.months.has(date.getMonth() + 1) && dayMatches(spec, date);
}

/** Ближайший момент строго после «after». null — расписание не наступит в ближайшие 5 лет (например, 31 февраля). */
export function nextCronRun(spec: CronSpec, after: Date): Date | null {
  const cursor = new Date(after.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const limit = after.getTime() + 5 * 366 * 86_400_000;
  for (let guard = 0; guard < 400_000 && cursor.getTime() < limit; guard++) {
    if (!spec.months.has(cursor.getMonth() + 1)) { cursor.setMonth(cursor.getMonth() + 1, 1); cursor.setHours(0, 0, 0, 0); continue; }
    if (!dayMatches(spec, cursor)) { cursor.setDate(cursor.getDate() + 1); cursor.setHours(0, 0, 0, 0); continue; }
    if (!spec.hours.has(cursor.getHours())) { cursor.setHours(cursor.getHours() + 1, 0, 0, 0); continue; }
    if (!spec.minutes.has(cursor.getMinutes())) { cursor.setMinutes(cursor.getMinutes() + 1, 0, 0); continue; }
    return cursor;
  }
  return null;
}

/** Несколько ближайших запусков — для подсказки «когда это сработает» в интерфейсе. */
export function upcomingRuns(spec: CronSpec, from: Date, count: number): Date[] {
  const result: Date[] = [];
  let cursor = from;
  while (result.length < count) {
    const next = nextCronRun(spec, cursor);
    if (!next) break;
    result.push(next);
    cursor = next;
  }
  return result;
}
