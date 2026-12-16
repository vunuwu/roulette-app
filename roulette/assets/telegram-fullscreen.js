(() => {
  const app = window.Telegram?.WebApp;
  // The shop embeds its own locker preview. Telegram Web uses a cross-origin frame.
  if (window.frameElement || !app || (!app.initData && (!app.platform || app.platform === 'unknown'))) return;

  const root = document.documentElement;
  const sides = ['top', 'right', 'bottom', 'left'];
  function updateSafeArea() {
    for (const side of sides) {
      const inset = (app.safeAreaInset?.[side] ?? 0) + (app.contentSafeAreaInset?.[side] ?? 0);
      const padding = side === 'top' && app.isFullscreen ? Math.max(64, inset) : inset;
      root.style.setProperty('--telegram-inset-' + side, padding + 'px');
    }
  }

  root.classList.add('in-telegram');
  updateSafeArea();
  app.onEvent?.('safeAreaChanged', updateSafeArea);
  app.onEvent?.('contentSafeAreaChanged', updateSafeArea);
  app.onEvent?.('fullscreenChanged', updateSafeArea);
  app.ready?.();

  if (app.isFullscreen) return;
  const expand = () => { if (!app.isFullscreen) app.expand?.(); };
  if (typeof app.requestFullscreen !== 'function' || (app.isVersionAtLeast && !app.isVersionAtLeast('8.0'))) {
    expand();
    return;
  }

  app.onEvent?.('fullscreenFailed', expand);
  try {
    app.requestFullscreen();
  } catch {
    expand();
  }
})();
