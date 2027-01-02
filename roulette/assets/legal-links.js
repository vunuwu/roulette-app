(() => {
  const footer = document.createElement('nav');
  footer.setAttribute('aria-label', 'Информация о магазине');
  footer.dataset.legalNav = '';
  footer.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px;margin:24px 0 16px';

  for (const [label, url] of [
    ['Пользовательское соглашение', '/legal/terms'],
    ['Политика конфиденциальности', '/legal/privacy'],
    ['Поддержка @honestitg', 'https://t.me/honestitg']
  ]) {
    const link = document.createElement('a');
    link.textContent = label;
    link.href = url;
    if (url.startsWith('/legal/')) link.dataset.legalLink = '';
    link.style.cssText = 'display:grid;place-items:center;flex:1 1 150px;min-height:44px;padding:8px;border:1px solid var(--line, rgba(225,255,246,.24));border-radius:var(--round-button, 14px);background:var(--tint, rgba(215,255,240,.07));color:inherit;text-align:center;text-decoration:none;font-size:12px;box-sizing:border-box';
    footer.appendChild(link);
  }

  const placeholders = document.querySelectorAll('[data-legal-footer]');
  for (const container of placeholders.length ? placeholders : document.querySelectorAll('main')) {
    if (!container.querySelector('[data-legal-nav]')) container.appendChild(footer.cloneNode(true));
  }

  document.addEventListener('click', event => {
    const link = event.target.closest('a[data-legal-link]');
    const webApp = window.Telegram?.WebApp;
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey ||
        event.ctrlKey || event.shiftKey || event.altKey || !webApp?.initData ||
        typeof webApp.openLink !== 'function' || link.protocol !== 'https:') return;

    try {
      webApp.openLink(link.href);
      event.preventDefault();
    } catch {
      // Если клиент Telegram не поддерживает openLink, сработает обычная ссылка.
    }
  });
})();
