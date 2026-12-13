// Тема выбирается ДО отрисовки страницы (отдельным файлом, а не встроенным скриптом: строгая политика безопасности запрещает встроенные скрипты).
(function () {
  try {
    var saved = localStorage.getItem('sm-theme');
    var theme = saved === 'light' || saved === 'dark' ? saved : (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    document.documentElement.setAttribute('data-theme', theme);
  } catch (e) { /* хранилище недоступно — остаётся тёмная тема */ }
})();
