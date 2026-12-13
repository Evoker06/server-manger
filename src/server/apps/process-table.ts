// Список процессов компьютера и операции над «чужими» процессами — теми, что панель запустила до своего перезапуска.

import { execFile } from 'node:child_process';
import fs from 'node:fs';

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** Момент запуска в миллисекундах: вместе с pid отличает процесс от нового, получившего тот же номер. */
  startedMs: number;
  name: string;
  /** Группа процессов (только Linux/macOS): сохраняется, даже когда родитель завершился. */
  group?: number;
}
export type ProcessLister = () => Promise<ProcessInfo[]>;

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
  });
}

// Только одинарные кавычки: так команда без искажений передаётся в PowerShell
const WINDOWS_LIST = `Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { '{0};{1};{2};{3}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $_.Name } }`;

export function parseWindowsList(text: string): ProcessInfo[] {
  return text.split(/\r?\n/).flatMap(line => {
    const match = /^(\d+);(\d+);(\d+);(.*)$/.exec(line.trim());
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), startedMs: Number(match[3]), name: match[4] }] : [];
  });
}

function linuxList(): ProcessInfo[] {
  const boot = Number(/^btime (\d+)/m.exec(fs.readFileSync('/proc/stat', 'utf8'))?.[1] ?? 0) * 1000;
  const result: ProcessInfo[] = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      const fields = stat.slice(close + 2).split(' '); // состояние, ppid, группа, …, 20-е поле — время запуска в «тиках» (1/100 с)
      if (fields[0] === 'Z' || fields[0] === 'X') continue; // уже завершён, но ещё не убран системой
      result.push({ pid: Number(entry), ppid: Number(fields[1]), group: Number(fields[2]), startedMs: boot + Number(fields[19]) * 10, name: stat.slice(stat.indexOf('(') + 1, close) });
    } catch { /* процесс успел завершиться */ }
  }
  return result;
}

export const listProcesses: ProcessLister = async () => {
  if (process.platform === 'win32') {
    const list = parseWindowsList(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LIST]));
    if (!list.length) throw new Error('PowerShell не вернул список процессов');
    return list;
  }
  if (process.platform === 'linux') return linuxList();
  const text = await run('ps', ['-axo', 'pid=,ppid=,pgid=,lstart=,comm=']);
  return text.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), group: Number(match[3]), startedMs: Date.parse(match[4]), name: match[5] }] : [];
  });
};

/** Есть ли процесс с таким номером. Дёшево, но не отличает старый процесс от нового с тем же номером. */
export function pidExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Windows: «нажать Ctrl+C» в скрытой консоли чужого процесса — сервер Minecraft при этом сохраняет мир и выходит. */
export function windowsCtrlC(pid: number): Promise<void> {
  const script = [
    `$s = '[DllImport("kernel32.dll")] public static extern bool FreeConsole(); [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint p); [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(System.IntPtr h, bool a); [DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint e, uint g);'`,
    '$k = Add-Type -MemberDefinition $s -Name Console -Namespace ServerManager -PassThru',
    '[void]$k::FreeConsole()',
    `if ($k::AttachConsole(${Math.trunc(pid)})) { [void]$k::SetConsoleCtrlHandler([System.IntPtr]::Zero, $true); [void]$k::GenerateConsoleCtrlEvent(0, 0); Start-Sleep -Milliseconds 700 }`,
  ].join('; ');
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]).then(() => {});
}
