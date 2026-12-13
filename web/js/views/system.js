import { h, svg, mount, get, can, state, pageHead, bytes, duration, meter, percent, chip, empty, loading } from '../core.js';

function spark(values, { max = 100, label = '', format = v => v } = {}) {
  const width = 300, height = 70, pad = 3;
  const peak = max || Math.max(1, ...values);
  const points = values.map((v, i) => [pad + (values.length > 1 ? i / (values.length - 1) : 0) * (width - 2 * pad), height - pad - Math.min(1, v / peak) * (height - 2 * pad)]);
  const line = points.map(p => p.map(n => n.toFixed(1)).join(',')).join(' ');
  const el = svg('svg', { class: 'spark', viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': label },
    svg('line', { class: 'grid-line', x1: 0, x2: width, y1: height / 2, y2: height / 2 }),
    points.length > 1 ? svg('polygon', { class: 'area', points: `${points[0][0]},${height} ${line} ${points[points.length - 1][0]},${height}` }) : null,
    points.length > 1 ? svg('polyline', { class: 'line', points: line }) : null);
  return el;
}

export async function systemView(el) {
  el.append(pageHead('Система'));
  const box = h('div', null, loading());
  el.append(box);
  let stopped = false, timer;
  const draw = async () => {
    let info, history = [], usage = {}, apps = [];
    try { [info, history, usage, apps] = await Promise.all([get('/api/system'), get('/api/system/history'), can('apps.view') ? get('/api/system/apps').catch(() => ({})) : {}, can('apps.view') ? get('/api/apps').catch(() => []) : []]); } catch (error) { mount(box, h('div', { class: 'notice bad' }, error.message)); return; }
    if (stopped) return;
    const last = history[history.length - 1] || { cpu: 0, mem: 0, rx: 0, tx: 0 };
    mount(box, h('div', { class: 'stack' },
      h('div', { class: 'card' }, h('dl', { class: 'kv' }, h('dt', null, 'Компьютер'), h('dd', null, `${info.host.hostname} · ${info.host.platform} ${info.host.release} · ${info.host.arch}`), h('dt', null, 'Работает'), h('dd', null, duration(info.host.uptimeSeconds * 1000)),
        h('dt', null, 'Процессор'), h('dd', null, `${info.cpu.model || '—'} · ${info.cpu.cores} ядер`), h('dt', null, 'Node.js'), h('dd', null, info.host.node))),
      h('div', { class: 'grid cols-3' },
        h('div', { class: 'card' }, h('h3', null, `Процессор ${percent(info.cpu.usagePercent)}`), spark(history.map(p => p.cpu), { label: 'Процессор' }), h('div', { class: 'small muted' }, info.cpu.load.some(Boolean) ? `Нагрузка за 1/5/15 мин: ${info.cpu.load.join(' / ')}` : '')),
        h('div', { class: 'card' }, h('h3', null, `Память ${percent(info.memory.usedPercent)}`), spark(history.map(p => p.mem), { label: 'Память' }), h('div', { class: 'small muted' }, `${bytes(info.memory.usedBytes)} из ${bytes(info.memory.totalBytes)}`)),
        h('div', { class: 'card' }, h('h3', null, `Сеть ↓${bytes(info.network.receiveBytesPerSecond)}/с ↑${bytes(info.network.sendBytesPerSecond)}/с`), spark(history.map(p => p.rx + p.tx), { max: 0, label: 'Сеть' }), h('div', { class: 'small muted' }, 'Приём + отправка'))),
      info.disks.length ? h('div', { class: 'card' }, h('h2', null, 'Диски'), h('div', { class: 'stack' }, info.disks.map(d => h('div', null, h('div', { class: 'row between small' }, h('span', null, d.mount, ' ', h('span', { class: 'muted' }, [d.label, d.fsType].filter(Boolean).join(' · '))), h('span', { class: 'muted' }, `свободно ${bytes(d.freeBytes)} из ${bytes(d.totalBytes)}`)), meter(d.usedPercent))))) : null,
      info.temperatures.length || info.gpus.length ? h('div', { class: 'grid cols-2' },
        info.temperatures.length ? h('div', { class: 'card' }, h('h2', null, 'Температуры'), info.temperatures.map(t => h('div', { class: 'row between' }, h('span', { class: 'muted' }, t.label), chip(`${Math.round(t.celsius)} °C`, t.celsius >= 85 ? 'bad' : t.celsius >= 70 ? 'warn' : 'ok')))) : null,
        info.gpus.length ? h('div', { class: 'card' }, h('h2', null, 'Видеокарта'), info.gpus.map(g => h('div', null, h('strong', null, g.name), h('div', { class: 'small muted' }, `${g.utilizationPercent ?? '—'}% · ${g.memoryUsedMb ?? '—'} / ${g.memoryTotalMb ?? '—'} МБ · ${g.temperatureC ?? '—'} °C`)))) : null) : h('div', { class: 'muted small' }, 'Датчики температуры и видеокарта не обнаружены (поддерживаются датчики Linux/Windows и видеокарты NVIDIA через nvidia-smi).'),
      Object.keys(usage).length ? h('div', { class: 'card' }, h('h2', null, 'Нагрузка приложений'), h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('thead', null, h('tr', null, h('th', null, 'Приложение'), h('th', null, 'Процессов'), h('th', null, 'Процессор'), h('th', null, 'Память'))),
        h('tbody', null, Object.entries(usage).map(([id, u]) => h('tr', null, h('td', null, apps.find(a => a.id === Number(id))?.name ?? `№${id}`), h('td', null, u.processes), h('td', null, u.cpuPercent === null ? '…' : `${u.cpuPercent}%`), h('td', null, bytes(u.memoryBytes)))))))) : null));
  };
  await draw();
  timer = setInterval(draw, 5000);
  return () => { stopped = true; clearInterval(timer); };
}
