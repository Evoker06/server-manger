// Внешний (белый) IP этого компьютера — для кнопки «Узнать внешний IP» на странице «Серверы». Запрос уходит только по нажатию кнопки.

export class PublicIp {
  private cache: { at: number; ip: string } | null = null;
  private fetchFn: typeof fetch;

  constructor(options: { fetchFn?: typeof fetch } = {}) { this.fetchFn = options.fetchFn ?? fetch; }

  async get(): Promise<string | null> {
    if (this.cache && Date.now() - this.cache.at < 600_000) return this.cache.ip;
    try {
      const response = await this.fetchFn('https://ipwho.is/', { signal: AbortSignal.timeout(4000) });
      const data = await response.json() as { success?: boolean; ip?: string };
      if (data.success && data.ip) { this.cache = { at: Date.now(), ip: data.ip }; return data.ip; }
    } catch { /* нет интернета */ }
    return null;
  }
}
