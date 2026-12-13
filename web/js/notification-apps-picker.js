import { h, get } from './core.js';

export async function createNotificationAppsPicker(form) {
  let apps = [];
  try {
    const list = await get('/api/apps');
    apps = Array.isArray(list) ? list : [];
  } catch {
    apps = [];
  }

  const notif = form.original?.notifications ?? {};
  const draft = {
    discordAppsMode: notif.discordAppsMode === 'selected' ? 'selected' : 'all',
    discordAllowedApps: Array.isArray(notif.discordAllowedApps) ? notif.discordAllowedApps.map(String) : [],
    telegramAppsMode: notif.telegramAppsMode === 'selected' ? 'selected' : 'all',
    telegramAllowedApps: Array.isArray(notif.telegramAllowedApps) ? notif.telegramAllowedApps.map(String) : [],
  };

  const renderChannel = (channelId, title, modeField, listField) => {
    const groupName = `notif-apps-${channelId}`;
    const listBox = h('div', { class: 'stack tight', style: { marginTop: '8px' } });

    const syncField = () => {
      form.setField('notifications', modeField, draft[modeField]);
      form.setField('notifications', listField, [...draft[listField]]);
    };

    const paintApps = () => {
      const active = draft[modeField] === 'selected';
      listBox.style.display = active ? '' : 'none';
      if (!active) return;

      if (!apps.length) {
        listBox.replaceChildren(h('div', { class: 'small muted' }, 'Приложений пока нет.'));
        return;
      }

      const selected = new Set(draft[listField]);
      listBox.replaceChildren(
        h('div', { class: 'row tight' },
          h('button', {
            class: 'btn small',
            type: 'button',
            onclick: () => {
              draft[listField] = apps.map(a => String(a.id));
              paintApps();
              syncField();
            },
          }, 'Выбрать все'),
          h('button', {
            class: 'btn small',
            type: 'button',
            onclick: () => {
              draft[listField] = [];
              paintApps();
              syncField();
            },
          }, 'Снять все'),
        ),
        h('div', { class: 'stack tight' },
          apps.map(app => {
            const id = String(app.id);
            return h('label', { class: 'row tight', style: { cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: selected.has(id),
                onchange: e => {
                  const next = new Set(draft[listField]);
                  if (e.target.checked) next.add(id);
                  else next.delete(id);
                  draft[listField] = [...next];
                  syncField();
                },
              }),
              h('span', null, app.name),
              h('span', { class: 'small muted' }, `#${id}`),
            );
          }),
        ),
      );
    };

    const onModeChange = mode => {
      draft[modeField] = mode;
      paintApps();
      syncField();
    };

    paintApps();

    return h('div', { class: 'card subtle', style: { marginTop: '12px' } },
      h('h3', null, `${title} — приложения`),
      h('div', { class: 'row' },
        h('label', { class: 'row tight', style: { cursor: 'pointer' } },
          h('input', { type: 'radio', name: groupName, value: 'all', checked: draft[modeField] === 'all', onchange: () => onModeChange('all') }),
          h('span', null, 'Все приложения'),
        ),
        h('label', { class: 'row tight', style: { cursor: 'pointer' } },
          h('input', { type: 'radio', name: groupName, value: 'selected', checked: draft[modeField] === 'selected', onchange: () => onModeChange('selected') }),
          h('span', null, 'Только выбранные'),
        ),
      ),
      listBox,
    );
  };

  return h('div', { class: 'stack tight', style: { marginTop: '8px' } },
    renderChannel('discord', 'Discord', 'discordAppsMode', 'discordAllowedApps'),
    renderChannel('telegram', 'Telegram', 'telegramAppsMode', 'telegramAllowedApps'),
  );
}