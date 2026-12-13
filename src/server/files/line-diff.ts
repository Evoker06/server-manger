// Сравнение двух версий текста по строкам: сколько строк изменено, добавлено, удалено.
// Нужно для отчёта в журнале («файл изменён: изменено 2, добавлено 1»). Тот же алгоритм (и тот же счёт) — в браузере, в web/js/diff.js:
// редактор показывает отчёт до сохранения, журнал — после. Тест проверяет, что оба считают одинаково.
//
// Способ: общее начало и конец отбрасываются, в оставшейся середине ищется наибольшая общая последовательность строк.
// Блок подряд идущих удалённых и добавленных строк считается «изменением» (замена строки — это не «удалено + добавлено»).
// Для очень больших правок (середина больше MAX_CELLS ячеек) точный подсчёт слишком дорог — тогда отчёт приблизительный.

export interface LineChanges { changed: number; added: number; removed: number; approximate: boolean }

export const MAX_CELLS = 4_000_000;

export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n').map(line => (line.endsWith('\r') ? line.slice(0, -1) : line)); // CRLF и LF — одинаковые строки
  if (lines[lines.length - 1] === '') lines.pop();                                               // завершающий перевод строки — не отдельная строка
  return lines;
}

export function lineChanges(before: string, after: string): LineChanges {
  const a = splitLines(before), b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const middleA = a.slice(start, endA), middleB = b.slice(start, endB);
  const n = middleA.length, m = middleB.length;
  if (!n && !m) return { changed: 0, added: 0, removed: 0, approximate: false };
  if (n * m > MAX_CELLS) { const changed = Math.min(n, m); return { changed, added: m - changed, removed: n - changed, approximate: true }; }

  // table[i][j] — длина общей части хвостов middleA[i:] и middleB[j:]
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) table[i * width + j] = middleA[i] === middleB[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
  }
  let changed = 0, added = 0, removed = 0, blockRemoved = 0, blockAdded = 0;
  const closeBlock = () => { const both = Math.min(blockRemoved, blockAdded); changed += both; removed += blockRemoved - both; added += blockAdded - both; blockRemoved = blockAdded = 0; };
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && middleA[i] === middleB[j]) { closeBlock(); i++; j++; }
    else if (j >= m || (i < n && table[(i + 1) * width + j] >= table[i * width + j + 1])) { blockRemoved++; i++; }
    else { blockAdded++; j++; }
  }
  closeBlock();
  return { changed, added, removed, approximate: false };
}

/** Текст для журнала: «изменено строк: 2, добавлено: 1». Пустая строка — если изменений нет. */
export function describeChanges(changes: LineChanges): string {
  const parts: string[] = [];
  if (changes.changed) parts.push(`изменено строк: ${changes.changed}`);
  if (changes.added) parts.push(`добавлено: ${changes.added}`);
  if (changes.removed) parts.push(`удалено: ${changes.removed}`);
  return parts.length ? `${changes.approximate ? '≈ ' : ''}${parts.join(', ')}` : '';
}
