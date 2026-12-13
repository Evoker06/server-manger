// Сравнение двух версий текста по строкам для отчёта в редакторе файлов: «изменено 2, добавлено 1» и окно «Что изменено».
// Алгоритм и счёт те же, что на сервере (src/server/files/line-diff.ts): редактор показывает отчёт до сохранения,
// журнал панели — после, и числа совпадают. Модуль чистый (без обращений к странице), поэтому проверяется обычными тестами.

export const MAX_CELLS = 4_000_000;

export function splitLines(text) {
  if (text === '') return [];
  const lines = text.split('\n').map(line => (line.endsWith('\r') ? line.slice(0, -1) : line));
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Возвращает { ops, changed, added, removed, approximate }.
 * ops — список строк с пометками: { t: '=' | '-' | '+', text, a, b } (a и b — номера строки в старом и новом тексте, с единицы).
 */
export function diffLines(before, after) {
  const a = splitLines(before), b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const middleA = a.slice(start, endA), middleB = b.slice(start, endB);
  const n = middleA.length, m = middleB.length;
  const ops = [];
  for (let k = 0; k < start; k++) ops.push({ t: '=', text: a[k], a: k + 1, b: k + 1 });

  let changed = 0, added = 0, removed = 0, approximate = false;
  if (n * m > MAX_CELLS) {
    approximate = true;
    middleA.forEach((text, k) => ops.push({ t: '-', text, a: start + k + 1, b: null }));
    middleB.forEach((text, k) => ops.push({ t: '+', text, a: null, b: start + k + 1 }));
    changed = Math.min(n, m); removed = n - changed; added = m - changed;
  } else if (n || m) {
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) table[i * width + j] = middleA[i] === middleB[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
    let blockRemoved = 0, blockAdded = 0;
    const closeBlock = () => { const both = Math.min(blockRemoved, blockAdded); changed += both; removed += blockRemoved - both; added += blockAdded - both; blockRemoved = blockAdded = 0; };
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && middleA[i] === middleB[j]) { closeBlock(); ops.push({ t: '=', text: middleA[i], a: start + i + 1, b: start + j + 1 }); i++; j++; }
      else if (j >= m || (i < n && table[(i + 1) * width + j] >= table[i * width + j + 1])) { blockRemoved++; ops.push({ t: '-', text: middleA[i], a: start + i + 1, b: null }); i++; }
      else { blockAdded++; ops.push({ t: '+', text: middleB[j], a: null, b: start + j + 1 }); j++; }
    }
    closeBlock();
  }
  for (let k = 0; k < a.length - endA; k++) ops.push({ t: '=', text: a[endA + k], a: endA + k + 1, b: endB + k + 1 });
  return { ops, changed, added, removed, approximate };
}

/** Короткий отчёт: «изменено строк: 2, добавлено: 1». Пусто, если изменений нет. */
export function describeChanges(result) {
  const parts = [];
  if (result.changed) parts.push(`изменено строк: ${result.changed}`);
  if (result.added) parts.push(`добавлено: ${result.added}`);
  if (result.removed) parts.push(`удалено: ${result.removed}`);
  return parts.length ? `${result.approximate ? '≈ ' : ''}${parts.join(', ')}` : '';
}

/** Только изменённые места с `context` строками вокруг — для окна «Что изменено». Разрывы между кусками помечаются { t: '…' }. */
export function hunks(ops, context = 3) {
  const keep = new Uint8Array(ops.length);
  ops.forEach((op, index) => { if (op.t !== '=') for (let k = Math.max(0, index - context); k <= Math.min(ops.length - 1, index + context); k++) keep[k] = 1; });
  const out = [];
  let gap = false;
  ops.forEach((op, index) => {
    if (keep[index]) { if (gap && out.length) out.push({ t: '…', text: '' }); gap = false; out.push(op); } else gap = true;
  });
  return out;
}
