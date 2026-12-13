// Единый тип ошибки для всего сервера.
//
// Зачем он нужен: любую ошибку, которую можно показать пользователю («Файл не найден», «Нет прав»),
// мы бросаем как UserError с HTTP-статусом. Всё остальное — непредвиденная ошибка: пользователю
// показывается общее сообщение, а подробности пишутся только в журнал сервера.
// Так внутренние детали (пути, тексты SQL) никогда не попадают в ответ браузеру.

export class UserError extends Error {
  status: number;
  code: string;
  details: Record<string, unknown>;

  constructor(message: string, status = 400, code?: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'UserError';
    this.status = status;
    // Если код не указан, он соответствует статусу — программе-клиенту не придётся гадать по тексту (статус 404 с кодом «bad_request» вводил бы в заблуждение)
    this.code = code ?? ({ 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 413: 'payload_too_large', 429: 'too_many_requests' } as Record<number, string>)[status] ?? 'bad_request';
    this.details = details;
  }
}

/** Ошибка конфигурации: содержит ВСЕ найденные проблемы, а не только первую. */
export class ConfigError extends Error {
  problems: string[];

  constructor(problems: string[], file?: string) {
    super(`Ошибка в настройках${file ? ` (${file})` : ''}:\n - ${problems.join('\n - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}
