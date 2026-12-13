import { h, mount, get, post, state, pageHead, fail, toast, loading, dirtyBadge } from '../core.js';
import { createSettingsForm } from '../settings-form.js';
import { createNotificationAppsPicker } from '../notification-apps-picker.js';

const NOTIFICATION_BASE_FIELDS = ['discordWebhookUrl', 'telegramBotToken', 'telegramChatId', 'onAppCrash', 'onAppStart', 'onAgentLost'];

export async function settingsView(el) {
  el.append(pageHead('Настройки'));
  const box = h('div', null, loading());
  el.append(box);
  const data = await get('/api/settings');
  const form = createSettingsForm(data, { onChange: dirty => { state.dirty = dirty ? form.isDirty : null; saveButton.disabled = !dirty; badge.update(dirty); } });
  const badge = dirtyBadge(); // «Есть несохранённые изменения» — только пока изменения есть
  const appsPicker = await createNotificationAppsPicker(form);

  // Расширения (например, «Игроки Minecraft») включаются сами и не требуют ручной настройки, поэтому раздела «Расширения» здесь нет
  const sectionCards = Object.entries(data.schema).filter(([section]) => section !== 'extensions').map(([section, spec]) => h('div', { class: 'card' }, h('h2', null, spec.title),
    section === 'notifications' ? form.section(section, NOTIFICATION_BASE_FIELDS) : form.section(section),
    section === 'notifications' ? appsPicker : null,
    section === 'notifications' ? h('button', { class: 'btn', type: 'button', style: { marginTop: '12px' }, onclick: async () => { if (state.dirty) toast('Сначала сохраните настройки — проверка использует сохранённые значения', 'warn'); try { const r = await post('/api/settings/test-notification'); toast(r.message, r.ok ? 'ok' : 'bad'); } catch (e) { fail(e); } } }, 'Отправить проверочное сообщение') : null
  ));

  const saveButton = h('button', { class: 'btn primary', type: 'button', disabled: true, onclick: async () => {
    saveButton.disabled = true;
    try { await form.save(); } catch (error) { fail(error); saveButton.disabled = false; }
  } }, 'Сохранить настройки');

  mount(box, h('div', { class: 'stack' },
    h('div', { class: 'notice info' }, 'Параметры с пометкой «сразу» действуют без перезапуска, остальные — после перезапуска панели. Ошибка в любом параметре отклоняет всё изменение целиком; перед записью делается копия config.json.'),
    sectionCards, h('div', { class: 'row' }, saveButton, badge.el)));
  return () => { state.dirty = null; };
}