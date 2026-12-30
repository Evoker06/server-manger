// Мониторинг компьютера: процессор, память, диски, сеть, температуры, видеокарта, нагрузка отдельных приложений.
//
// Принципы:
//  - только встроенные средства Node и системы, никаких нативных модулей;
//  - всё, что может не сработать (датчик температуры, nvidia-smi, PowerShell), возвращает пустой результат, а не ошибку:
//    отсутствие датчика не должно ломать страницу «Система»;
//  - каждый внешний вызов ограничен по времени, результаты кэшируются — страницу можно открывать сколько угодно раз;
//  - платформы: Linux проверен; Windows и macOS написаны по документации команд и покрыты тестами разбора, но на настоящих
//    системах эти ветки здесь не запускались (см. README, «Что проверено»).

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Linux MemAvailable includes reclaimable cache; MemFree alone does not.
export function parseLinuxMemAvailable(meminfo: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(meminfo);
  if (!match) return null;
  const bytes = Number(match[1]) * 1024;
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}

export type ExecFn = (command: string, args: string[], timeoutMs: number) => Promise<string>;

export const defaultExec: ExecFn = (command, args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(command, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(String(stdout)));
});

export interface DiskInfo { mount: string; label: string; fsType: string; totalBytes: number; freeBytes: number; usedPercent: number }
export interface GpuInfo { name: string; utilizationPercent: number | null; memoryUsedMb: number | null; memoryTotalMb: number | null; temperatureC: number | null }
export interface Temperature { label: string; celsius: number }
export interface HistoryPoint { t: number; cpu: number; mem: number; rx: number; tx: number }
export interface ProcessSample { pid: number; ppid: number; rssBytes: number; cpuSeconds: number }
export interface AppUsage { pid: number; processes: number; memoryBytes: number; cpuPercent: number | null }
export type AppUsageMap = Map<number, AppUsage>;

export interface MonitorOptions {
  platform?: string;
  exec?: ExecFn;
  intervalMs?: number;
  historyPoints?: number;
  /** Подмена корня /proc и /sys в тестах. */
  procDir?: string;
  sysDir?: string;
  now?: () => number;
}

const REAL_FILESYSTEMS = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'ntfs', 'ntfs3', 'vfat', 'exfat', 'fuseblk', 'nfs', 'nfs4', 'cifs', 'smb3', 'reiserfs', 'jfs']);

/** Разбор вывода «netstat -e» на Windows: первая строка из имени и двух чисел — принято/отправлено байт. Не зависит от языка системы. */
export function parseNetstatBytes(text: string): { rx: number; tx: number } | null {
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*\S+\s+(\d{3,})\s+(\d{3,})\s*$/.exec(line);
    if (match) return { rx: Number(match[1]), tx: Number(match[2]) };
  }
  return null;
}

/** Разбор вывода nvidia-smi (csv без заголовка и единиц). */
export function parseNvidiaSmi(text: string): GpuInfo[] {
  const number = (value: string | undefined) => { const parsed = Number(value); return value !== undefined && value.trim() !== '' && Number.isFinite(parsed) ? parsed : null; };
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
    const [name, util, used, total, temperature] = line.split(',').map(part => part.trim());
    return { name, utilizationPercent: number(util), memoryUsedMb: number(used), memoryTotalMb: number(total), temperatureC: number(temperature) };
  }).filter(gpu => gpu.name);
}

/** Разбор списка процессов Windows из PowerShell (ConvertTo-Json). Время процессора приходит в единицах по 100 нс. */
export function parseWindowsProcesses(json: string): ProcessSample[] {
  let data: unknown;
  try { data = JSON.parse(json); } catch { return []; }
  const list = Array.isArray(data) ? data : data ? [data] : [];
  return list.map((item: Record<string, unknown>) => ({
    pid: Number(item.ProcessId), ppid: Number(item.ParentProcessId), rssBytes: Number(item.WorkingSetSize) || 0,
    cpuSeconds: ((Number(item.KernelModeTime) || 0) + (Number(item.UserModeTime) || 0)) / 1e7,
  })).filter(sample => Number.isInteger(sample.pid) && sample.pid > 0);
}

export class SystemMonitor {
  private opts: Required<Omit<MonitorOptions, 'procDir' | 'sysDir'>> & Pick<MonitorOptions, 'procDir' | 'sysDir'>;
  private timer: NodeJS.Timeout | null = null;
  private points: HistoryPoint[] = [];
  private lastCpu: { idle: number; total: number } | null = null;
  private lastCores: Array<{ idle: number; total: number }> | null = null;
  private lastNet: { rx: number; tx: number; at: number } | null = null;
  private cpuPercent = 0;
  private corePercents: number[] = [];
  private netRates = { rx: 0, tx: 0 };
  private cache = new Map<string, { at: number; value: unknown }>();
  private lastProcesses: { at: number; byPid: Map<number, ProcessSample> } | null = null;

  constructor(options: MonitorOptions = {}) {
    this.opts = { platform: process.platform, exec: defaultExec, intervalMs: 5000, historyPoints: 120, now: Date.now, ...options };
  }

  /* ---------- выборка раз в интервал ---------- */

  start(): void {
    if (this.timer) return;
    void this.sample();
    this.timer = setInterval(() => { void this.sample(); }, this.opts.intervalMs);
    this.timer.unref();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async sample(): Promise<HistoryPoint> {
    const cpus = os.cpus();
    const times = cpus.reduce((sum, cpu) => ({ idle: sum.idle + cpu.times.idle, total: sum.total + cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq }), { idle: 0, total: 0 });
    if (this.lastCpu && times.total > this.lastCpu.total) this.cpuPercent = Math.round((1 - (times.idle - this.lastCpu.idle) / (times.total - this.lastCpu.total)) * 1000) / 10;
    this.lastCpu = times;

    const currentCores = cpus.map(cpu => ({
      idle: cpu.times.idle,
      total: cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq,
    }));
    if (this.lastCores && this.lastCores.length === currentCores.length) {
      this.corePercents = currentCores.map((cur, idx) => {
        const prev = this.lastCores![idx];
        const deltaTotal = cur.total - prev.total;
        if (deltaTotal <= 0) return this.corePercents[idx] ?? 0;
        const deltaIdle = Math.max(0, cur.idle - prev.idle);
        const pct = (1 - deltaIdle / deltaTotal) * 100;
        return Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10;
      });
    } else {
      this.corePercents = currentCores.map(() => 0);
    }
    this.lastCores = currentCores;

    const counters = await this.networkCounters();
    const now = this.opts.now();
    if (counters && this.lastNet && now > this.lastNet.at) {
      const seconds = (now - this.lastNet.at) / 1000;
      this.netRates = { rx: Math.max(0, (counters.rx - this.lastNet.rx) / seconds), tx: Math.max(0, (counters.tx - this.lastNet.tx) / seconds) };
    }
    if (counters) this.lastNet = { ...counters, at: now };

    const point: HistoryPoint = { t: now, cpu: this.cpuPercent, mem: this.memory().usedPercent, rx: Math.round(this.netRates.rx), tx: Math.round(this.netRates.tx) };
    this.points.push(point);
    if (this.points.length > this.opts.historyPoints) this.points.shift();
    return point;
  }

  history(): HistoryPoint[] { return [...this.points]; }

  /* ---------- мгновенные значения ---------- */

  memory() {
    const total = os.totalmem();
    let available = os.freemem();
    if (process.platform === 'linux') {
      try {
        available = parseLinuxMemAvailable(fs.readFileSync('/proc/meminfo', 'utf8')) ?? available;
      } catch { /* /proc may be unavailable; fall back to Node's value. */ }
    }
    const free = Math.max(0, Math.min(total, available));
    return { totalBytes: total, freeBytes: free, usedBytes: total - free, usedPercent: total > 0 ? Math.round((1 - free / total) * 1000) / 10 : 0 };
  }

  private async cached<T>(key: string, ttlMs: number, load: () => Promise<T>, force = false): Promise<T> {
    const hit = this.cache.get(key);
    const now = this.opts.now();
    if (!force && hit && now - hit.at < ttlMs) return hit.value as T;
    const value = await load();
    this.cache.set(key, { at: now, value });
    return value;
  }

  async networkCounters(): Promise<{ rx: number; tx: number } | null> {
    try {
      if (this.opts.platform === 'linux') {
        const text = await fs.promises.readFile(path.join(this.opts.procDir ?? '/proc', 'net', 'dev'), 'utf8');
        let rx = 0, tx = 0;
        for (const line of text.split('\n').slice(2)) {
          const [name, rest] = line.split(':');
          if (!rest || name.trim() === 'lo') continue;
          const fields = rest.trim().split(/\s+/).map(Number);
          rx += fields[0] || 0; tx += fields[8] || 0;
        }
        return { rx, tx };
      }
      if (this.opts.platform === 'win32') return parseNetstatBytes(await this.opts.exec('netstat', ['-e'], 4000));
    } catch { /* счётчики недоступны */ }
    return null;
  }

  async temperatures(): Promise<Temperature[]> {
    return this.cached('temps', 10_000, async () => {
      const result: Temperature[] = [];
      try {
        if (this.opts.platform === 'linux') {
          const sys = this.opts.sysDir ?? '/sys';
          const read = async (file: string) => (await fs.promises.readFile(file, 'utf8')).trim();
          for (const zone of await fs.promises.readdir(path.join(sys, 'class', 'thermal')).catch(() => [] as string[])) {
            if (!zone.startsWith('thermal_zone')) continue;
            const dir = path.join(sys, 'class', 'thermal', zone);
            const celsius = Number(await read(path.join(dir, 'temp')).catch(() => '')) / 1000;
            if (Number.isFinite(celsius) && celsius > -50 && celsius < 150) result.push({ label: await read(path.join(dir, 'type')).catch(() => zone), celsius });
          }
          for (const hwmon of await fs.promises.readdir(path.join(sys, 'class', 'hwmon')).catch(() => [] as string[])) {
            const dir = path.join(sys, 'class', 'hwmon', hwmon);
            const chip = await read(path.join(dir, 'name')).catch(() => hwmon);
            for (const file of await fs.promises.readdir(dir).catch(() => [] as string[])) {
              if (!/^temp\d+_input$/.test(file)) continue;
              const celsius = Number(await read(path.join(dir, file)).catch(() => '')) / 1000;
              if (!Number.isFinite(celsius) || celsius <= -50 || celsius >= 150) continue;
              const label = await read(path.join(dir, file.replace('_input', '_label'))).catch(() => '');
              result.push({ label: label ? `${chip}: ${label}` : chip, celsius });
            }
          }
        } else if (this.opts.platform === 'win32') {
          // Работает не на всех компьютерах и обычно требует прав администратора — тогда список просто пуст
          const json = await this.opts.exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature | Select-Object InstanceName,CurrentTemperature | ConvertTo-Json -Compress'], 6000);
          const data = JSON.parse(json || 'null');
          for (const item of Array.isArray(data) ? data : data ? [data] : []) {
            const celsius = Number(item.CurrentTemperature) / 10 - 273.15;
            if (Number.isFinite(celsius)) result.push({ label: String(item.InstanceName ?? 'ACPI').split('\\').pop() as string, celsius: Math.round(celsius * 10) / 10 });
          }
        }
      } catch { /* датчиков нет или нет прав */ }
      return result;
    });
  }

  async gpus(): Promise<GpuInfo[]> {
    return this.cached('gpu', 5000, async () => {
      try {
        const text = await this.opts.exec('nvidia-smi', ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'], 4000);
        return parseNvidiaSmi(text);
      } catch { return []; } // нет nvidia-smi: видеокарта другого производителя или драйвер не установлен
    });
  }

  /** force — не брать из кэша (список дисков для файлового менеджера должен быть свежим: могли подключить флешку). */
  async disks(force = false): Promise<DiskInfo[]> {
    return this.cached('disks', 20_000, async () => {
      const result: DiskInfo[] = [];
      const withTimeout = <T,>(promise: Promise<T>): Promise<T | null> => Promise.race([promise, new Promise<null>(resolve => setTimeout(() => resolve(null), 3000).unref())]).catch(() => null);
      const add = async (mount: string, label: string, fsType: string, probe: string) => {
        const stats = await withTimeout(fs.promises.statfs(probe));
        if (!stats) return;
        const total = Number(stats.blocks) * Number(stats.bsize);
        const free = Number(stats.bavail) * Number(stats.bsize);
        if (total <= 0) return;
        result.push({ mount, label, fsType, totalBytes: total, freeBytes: free, usedPercent: Math.round((1 - free / total) * 1000) / 10 });
      };
      if (this.opts.platform === 'win32') {
        // statfs понимает корни дисков Windows; недоступный диск просто не отвечает за 3 секунды и пропускается
        await Promise.all('CDEFGHIJKLMNOPQRSTUVWXYZAB'.split('').map(letter => add(`${letter}:\\`, `${letter}:`, '', `${letter}:\\`)));
        result.sort((a, b) => a.mount.localeCompare(b.mount));
      } else if (this.opts.platform === 'linux') {
        const seenDevices = new Set<string>();
        const mounts = await fs.promises.readFile(path.join(this.opts.procDir ?? '/proc', 'self', 'mounts'), 'utf8').catch(() => '');
        const entries: Array<{ device: string; mount: string; type: string }> = [];
        for (const line of mounts.split('\n')) {
          const [device, mountRaw, type] = line.split(' ');
          if (!device || !mountRaw || !REAL_FILESYSTEMS.has(type)) continue;
          entries.push({ device, mount: mountRaw.replace(/\\040/g, ' '), type });
        }
        const unique = entries.filter(entry => {
          if (seenDevices.has(entry.device) || entry.mount.startsWith('/snap/') || entry.mount.startsWith('/var/lib/docker/')) return false; // один диск, смонтированный дважды, — один раз
          seenDevices.add(entry.device);
          return true;
        });
        // Параллельно: зависший сетевой диск задерживает страницу не на 3 секунды × число дисков, а всего на 3 секунды
        await Promise.all(unique.map(entry => add(entry.mount, path.basename(entry.device), entry.type, entry.mount)));
        result.sort((a, b) => a.mount.localeCompare(b.mount));
      } else {
        await add('/', '/', '', '/');
      }
      return result;
    }, force);
  }

  async snapshot() {
    // Не полагаемся только на фоновый таймер: удалённый агент может получить
    // запрос сразу после запуска или после паузы. Снимаем CPU-счётчики при
    // запросе, чтобы corePercents всегда содержал актуальный список ядер.
    await this.sample();
    const cpus = os.cpus();
    const [disks, temperatures, gpus] = await Promise.all([this.disks(), this.temperatures(), this.gpus()]);
    return {
      host: { hostname: os.hostname(), platform: this.opts.platform, release: os.release(), arch: os.arch(), uptimeSeconds: Math.round(os.uptime()), node: process.version },
      cpu: { model: cpus[0]?.model?.trim() ?? '', cores: cpus.length, usagePercent: this.cpuPercent, corePercents: [...this.corePercents], load: os.loadavg().map(value => Math.round(value * 100) / 100) },
      memory: this.memory(),
      network: { receiveBytesPerSecond: Math.round(this.netRates.rx), sendBytesPerSecond: Math.round(this.netRates.tx) },
      disks, temperatures, gpus,
    };
  }

  /* ---------- нагрузка приложений (по дереву процессов) ---------- */

  async processTable(): Promise<ProcessSample[]> {
    try {
      if (this.opts.platform === 'linux') {
        const proc = this.opts.procDir ?? '/proc';
        const clock = 100; // обычное значение CLK_TCK; точнее узнать без нативных вызовов нельзя
        const pageSize = 4096;
        const samples: ProcessSample[] = [];
        for (const name of await fs.promises.readdir(proc)) {
          if (!/^\d+$/.test(name)) continue;
          const text = await fs.promises.readFile(path.join(proc, name, 'stat'), 'utf8').catch(() => '');
          const close = text.lastIndexOf(')'); // имя процесса может содержать пробелы и скобки — разбираем после последней «)»
          if (close < 0) continue;
          const fields = text.slice(close + 2).split(' ');
          samples.push({ pid: Number(name), ppid: Number(fields[1]), cpuSeconds: (Number(fields[11]) + Number(fields[12])) / clock, rssBytes: Number(fields[21]) * pageSize });
        }
        return samples;
      }
      if (this.opts.platform === 'win32') {
        return parseWindowsProcesses(await this.opts.exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime | ConvertTo-Json -Compress'], 10_000));
      }
      const text = await this.opts.exec('ps', ['-axo', 'pid=,ppid=,rss='], 5000); // macOS и другие: без времени процессора
      return text.split('\n').map(line => line.trim().split(/\s+/).map(Number)).filter(parts => parts.length === 3 && parts.every(Number.isFinite)).map(([pid, ppid, rss]) => ({ pid, ppid, rssBytes: rss * 1024, cpuSeconds: NaN }));
    } catch { return []; }
  }

  /** Сумма по дереву процессов каждого запущенного приложения. Процент процессора — за время между двумя вызовами (первый вызов: null). */
  async appUsage(roots: Array<{ appId: number; pid: number }>): Promise<AppUsageMap> {
    const table = await this.processTable();
    const now = this.opts.now();
    const children = new Map<number, ProcessSample[]>();
    for (const sample of table) { const list = children.get(sample.ppid) ?? []; list.push(sample); children.set(sample.ppid, list); }
    const byPid = new Map(table.map(sample => [sample.pid, sample]));
    const previous = this.lastProcesses;
    const result: AppUsageMap = new Map();
    for (const root of roots) {
      const tree: ProcessSample[] = [];
      const stack = byPid.has(root.pid) ? [byPid.get(root.pid) as ProcessSample] : [];
      const seen = new Set<number>();
      while (stack.length) {
        const current = stack.pop() as ProcessSample;
        if (seen.has(current.pid)) continue;
        seen.add(current.pid);
        tree.push(current);
        stack.push(...(children.get(current.pid) ?? []));
      }
      let cpuPercent: number | null = null;
      if (previous && now > previous.at && tree.every(sample => Number.isFinite(sample.cpuSeconds))) {
        const before = tree.reduce((sum, sample) => sum + (previous.byPid.get(sample.pid)?.cpuSeconds ?? sample.cpuSeconds), 0);
        const after = tree.reduce((sum, sample) => sum + sample.cpuSeconds, 0);
        cpuPercent = Math.max(0, Math.round(((after - before) / ((now - previous.at) / 1000)) * 1000) / 10);
      }
      result.set(root.appId, { pid: root.pid, processes: tree.length, memoryBytes: tree.reduce((sum, sample) => sum + sample.rssBytes, 0), cpuPercent });
    }
    this.lastProcesses = { at: now, byPid };
    return result;
  }
}