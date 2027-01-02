(() => {
  const themeKey = 'honestistore-theme';
  const soundKey = 'honestistore-sound';
  const root = document.documentElement;
  const read = key => {
    try { return localStorage.getItem(key); } catch { return null; }
  };
  const save = (key, value) => {
    try { localStorage.setItem(key, value); } catch {}
  };

  let dark = read(themeKey) === 'dark';
  let sound = read(soundKey) !== 'off';
  root.dataset.honestiTheme = dark ? 'dark' : 'light';
  window.HonestiPreferences = { get soundEnabled() { return sound; } };

  function apply() {
    root.dataset.honestiTheme = dark ? 'dark' : 'light';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#111627' : '#f6f8ff');
    for (const button of document.querySelectorAll('[data-theme-toggle]')) {
      button.textContent = dark ? 'Тема: тёмная' : 'Тема: светлая';
      button.setAttribute('aria-pressed', String(dark));
    }
    for (const button of document.querySelectorAll('[data-sound-toggle]')) {
      button.textContent = sound ? 'Звук: вкл.' : 'Звук: выкл.';
      button.setAttribute('aria-pressed', String(sound));
    }
  }

  function setSound(enabled) {
    if (sound === enabled) return;
    sound = enabled;
    document.dispatchEvent(new Event('honesti-sound-change'));
  }

  function makeButton(attribute, label, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute(attribute, '');
    button.setAttribute('aria-label', label);
    button.addEventListener('click', action);
    return button;
  }

  document.addEventListener('DOMContentLoaded', () => {
    for (const group of document.querySelectorAll('[data-miniapp-preferences]')) {
      group.append(makeButton('data-theme-toggle', 'Тёмная тема', () => {
        dark = !dark;
        save(themeKey, dark ? 'dark' : 'light');
        apply();
      }));
      if (group.hasAttribute('data-sound-controls')) {
        group.append(makeButton('data-sound-toggle', 'Звук', () => {
          setSound(!sound);
          save(soundKey, sound ? 'on' : 'off');
          apply();
        }));
      }
      group.hidden = false;
    }
    apply();
  });

  function sync() {
    const savedTheme = read(themeKey);
    const savedSound = read(soundKey);
    if (savedTheme !== null) dark = savedTheme === 'dark';
    if (savedSound !== null) setSound(savedSound !== 'off');
    apply();
  }

  window.addEventListener('storage', event => {
    if (event.key === themeKey || event.key === soundKey) sync();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) sync(); });
})();
