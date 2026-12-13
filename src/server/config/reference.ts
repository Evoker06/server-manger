// Справочник параметров config.json в формате Markdown. Генерируется из схемы (schema.ts),
// поэтому описание в документации не может разойтись с тем, что на самом деле проверяет панель.
import { SCHEMA } from './schema.ts';

export function renderConfigReference(): string {
  const lines: string[] = [
    '# Справочник параметров config.json',
    '',
    '> Файл создан автоматически командой `node scripts/config-init.ts --reference` из схемы настроек. Не редактируйте его вручную.',
    '',
    'Значения в `config.json` можно менять любым текстовым редактором. После изменения параметров, помеченных «перезапуск», панель нужно перезапустить.',
    'Недостающие параметры панель добавляет сама при запуске (со значениями по умолчанию), ваши значения она не меняет. Перед каждой записью создаётся копия `config.json.bak-<время>`.',
    '',
  ];
  for (const [section, spec] of Object.entries(SCHEMA)) {
    lines.push(`## \`${section}\` — ${spec.title}`, '', '| Параметр | По умолчанию | Описание |', '|---|---|---|');
    for (const [field, fieldSpec] of Object.entries(spec.fields)) {
      const shown = fieldSpec.secret ? '*(создаётся автоматически / пусто)*' : '`' + JSON.stringify(fieldSpec.default) + '`';
      const notes = [
        fieldSpec.min !== undefined ? `от ${fieldSpec.min} до ${fieldSpec.max}` : '',
        fieldSpec.choices ? `варианты: ${fieldSpec.choices.join(', ')}` : '',
        fieldSpec.secret ? '**секрет**' : '',
        fieldSpec.restart ? 'перезапуск' : '',
      ].filter(Boolean).join('; ');
      lines.push(`| \`${field}\` | ${shown} | ${fieldSpec.description}${notes ? ` *(${notes})*` : ''} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
