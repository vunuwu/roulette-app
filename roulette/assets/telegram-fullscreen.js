(() => {
  const app = window.Telegram?.WebApp;
  // The shop embeds its own locker preview. Telegram Web uses a cross-origin frame.
  if (window.frameElement || !app || (!app.initData && (!app.platform || app.platform === 'unknown'))) return;

  const root = document.documentElement;
  const sides = ['top', 'right', 'bottom', 'left'];
  function updateLayout() {
    const height = app.viewportStableHeight || app.viewportHeight || window.innerHeight;
    root.style.setProperty('--telegram-viewport-height', height + 'px');

    for (const side of sides) {
      const inset = (app.safeAreaInset?.[side] ?? 0) + (app.contentSafeAreaInset?.[side] ?? 0);
      const padding = side === 'top' && app.isFullscreen && inset === 0 ? 56 : inset;
      root.style.setProperty('--telegram-inset-' + side, padding + 'px');
    }
  }

  root.classList.add('in-telegram');
  updateLayout();
  app.onEvent?.('viewportChanged', updateLayout);
  app.onEvent?.('safeAreaChanged', updateLayout);
  app.onEvent?.('contentSafeAreaChanged', updateLayout);
  app.onEvent?.('fullscreenChanged', updateLayout);
  window.addEventListener('resize', updateLayout);

  const expand = () => { if (!app.isFullscreen && !app.isExpanded) app.expand?.(); };
  expand();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => app.ready?.(), { once: true });
  } else {
    app.ready?.();
  }

  if (app.isFullscreen) return;
  if (typeof app.requestFullscreen !== 'function' || (app.isVersionAtLeast && !app.isVersionAtLeast('8.0'))) return;

  app.onEvent?.('fullscreenFailed', expand);
  try {
    app.requestFullscreen();
  } catch {
    expand();
  }
})();
