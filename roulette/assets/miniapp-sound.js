(() => {
  const labels = {
    spin: 'Прокрутка рулетки',
    result: 'Результат рулетки',
    cart: 'Добавление в корзину',
    music: 'Фоновая музыка на всех страницах',
  };
  const pageSlots = document.body.dataset.sounds?.split(' ') || [];
  const effectSlots = pageSlots.filter(slot => slot !== 'music');
  const musicKey = 'honestistore-background-position';
  let trackVersion = '';
  const hasDefault = slot => slot === 'spin' || slot === 'result';
  const fileLimit = 2 * 1024 * 1024;
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  const custom = new Set();
  const downloads = new Map();
  const decoded = new Map();
  const defaults = new Map();
  let context;
  let playing;
  let media;
  let background;
  let backgroundSlot;
  let playback = 0;

  const enabled = () => window.HonestiPreferences?.soundEnabled !== false;
  let configuration;
  function loadSettings() {
    if (!configuration) {
      configuration = fetch('/api/sounds', { cache: 'no-store' }).then(async response => {
        if (!response.ok) throw Error('Не удалось получить настройки звука.');
        const data = await response.json();
        trackVersion = data.trackVersion || '';
        for (const slot of data.custom) custom.add(slot);
      }).catch(() => { configuration = null; });
    }
    return configuration;
  }

  function rememberPosition() {
    if (!background || !background.readyState || background.seeking) return;
    try {
      sessionStorage.setItem(musicKey, JSON.stringify({
        slot: backgroundSlot, version: trackVersion, time: background.currentTime,
      }));
    } catch {}
  }

  function restorePosition() {
    if (!background || !Number.isFinite(background.duration) || !background.duration) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem(musicKey));
      if (saved?.slot === backgroundSlot && saved.version === trackVersion &&
          Number.isFinite(saved.time) && saved.time >= 0) {
        background.currentTime = saved.time % background.duration;
      }
    } catch {}
  }

  function startBackground() {
    if (!background || !enabled() || document.hidden || media?.preview || !background.paused) return;
    // Autoplay can be denied until the webview receives a real tap.
    void background.play().catch(() => {});
  }

  function updateBackground(changedSlot) {
    const slot = custom.has('music') ? 'music' : custom.has('cart') ? 'cart' : null;
    if (slot !== backgroundSlot || slot === changedSlot) {
      if (background) {
        background.onloadedmetadata = null;
        background.pause();
      }
      backgroundSlot = slot;
      background = slot ? new Audio('/api/sounds/' + slot + (changedSlot ? '?v=' + Date.now() : '')) : null;
      if (background) {
        background.loop = true;
        background.volume = .35;
        if (!changedSlot) background.onloadedmetadata = restorePosition;
      }
    }
    startBackground();
  }

  if (window.self === window.top && document.body.hasAttribute('data-store-music')) {
    void loadSettings().then(() => updateBackground());
    document.addEventListener('click', startBackground, { capture: true });
    document.addEventListener('keydown', startBackground);
    window.addEventListener('pageshow', event => {
      if (event.persisted) restorePosition();
      startBackground();
    });
  }

  function getContext() {
    if (!context && AudioContext) context = new AudioContext();
    return context;
  }

  async function resume() {
    try {
      const audio = getContext();
      if (audio && audio.state !== 'running') await audio.resume();
      return audio;
    } catch { return null; }
  }

  function stop() {
    playback++;
    if (playing) playing.stop();
    playing = null;
    if (media) media.close();
    return playback;
  }

  // Start media within the tap handler. WebViews can leave AudioContext.resume() pending.
  function playMedia(slot, file, duration, status) {
    stop();
    const player = new Audio();
    const localUrl = file ? URL.createObjectURL(file) : null;
    let timer;
    function close(message = '') {
      if (media?.player !== player) return;
      media = null;
      clearTimeout(timer);
      player.pause();
      player.removeAttribute('src');
      player.load();
      if (localUrl) URL.revokeObjectURL(localUrl);
      if (status) {
        status.textContent = message;
        startBackground();
      }
    }
    media = { player, close, preview: Boolean(status) };
    if (status) background?.pause();
    if (status) status.textContent = 'Загружаем звук…';
    player.loop = duration > 0;
    player.onended = () => close();
    player.onerror = () => close(player.error?.code === 2
      ? 'Не удалось скачать звук. Проверьте соединение и повторите.'
      : 'Не удалось открыть аудио. Попробуйте MP3 или WAV.');
    player.onplaying = () => {
      if (media?.player !== player) return;
      if (status) status.textContent = 'Воспроизводится…';
    };
    player.src = localUrl || '/api/sounds/' + slot;
    if (duration) timer = setTimeout(close, duration * 1000);
    try {
      player.play().catch(error => close(error.name === 'NotAllowedError'
        ? 'Браузер заблокировал звук. Разрешите воспроизведение и нажмите ещё раз.'
        : 'Не удалось воспроизвести файл. Попробуйте MP3 или WAV.'));
    } catch { close('Не удалось запустить плеер.'); }
  }

  function download(slot) {
    if (!downloads.has(slot)) {
      const pending = loadSettings().then(async () => {
        if (!custom.has(slot)) return null;
        const response = await fetch('/api/sounds/' + slot, { cache: 'no-store' });
        return response.ok ? response.arrayBuffer() : null;
      }).catch(() => null);
      downloads.set(slot, pending);
      pending.then(bytes => {
        if (!bytes && downloads.get(slot) === pending) downloads.delete(slot);
      });
    }
    return downloads.get(slot);
  }

  function prefetch() {
    if (enabled()) for (const slot of effectSlots) void download(slot);
  }

  function customClip(slot, audio) {
    if (!decoded.has(slot)) {
      const pending = download(slot).then(bytes => bytes ? audio.decodeAudioData(bytes.slice(0)) : null).catch(() => null);
      decoded.set(slot, pending);
      pending.then(clip => {
        if (!clip && decoded.get(slot) === pending) decoded.delete(slot);
      });
    }
    return decoded.get(slot);
  }

  function defaultClip(slot, audio) {
    if (!hasDefault(slot)) return null;
    if (defaults.has(slot)) return defaults.get(slot);
    const rate = audio.sampleRate;
    const spin = slot === 'spin';
    const buffer = audio.createBuffer(1, Math.ceil(rate * (spin ? 3.2 : .3)), rate);
    const samples = buffer.getChannelData(0);
    const count = spin ? 23 : 1;

    for (let tick = 0; tick < count; tick++) {
      const start = spin ? Math.floor(rate * 3.13 * (tick / (count - 1)) ** 1.65) : 0;
      const end = Math.min(samples.length - start, Math.round(rate * (spin ? .035 : .3)));
      for (let sample = 0; sample < end; sample++) {
        const time = sample / rate;
        const noise = Math.random() * 2 - 1;
        const impact = noise * (spin ? .19 : .11) * Math.exp(-time * (spin ? 165 : 72));
        const resonance = Math.sin(time * Math.PI * 2 * (spin ? 350 : 167 - 150 * time));
        const attack = Math.min(1, time * 1200);
        samples[start + sample] += attack * (impact + resonance * (spin ? .13 : .28) * Math.exp(-time * (spin ? 142 : 21)));
      }
    }

    defaults.set(slot, buffer);
    return buffer;
  }

  async function play(slot, duration = 0, preview = false) {
    if ((!enabled() && !preview) || document.hidden) return false;
    if (!preview && slot === backgroundSlot && !background?.paused) return false;
    if (custom.has(slot) && context?.state !== 'running') {
      playMedia(slot, null, duration);
      return true;
    }
    const request = stop();
    const started = performance.now();
    const audio = await resume();
    if (!audio || request !== playback) return false;

    const clip = await customClip(slot, audio);
    if (custom.has(slot) && !clip && request === playback && !document.hidden && enabled()) {
      const remaining = duration ? duration - (performance.now() - started) / 1000 : 0;
      if (remaining < 0 || (duration && !remaining)) return false;
      playMedia(slot, null, remaining);
      return true;
    }
    const buffer = clip || defaultClip(slot, audio);
    const elapsed = (performance.now() - started) / 1000;
    if (!buffer || request !== playback || document.hidden ||
        (!preview && (!enabled() || (duration && elapsed >= duration)))) return false;

    const source = audio.createBufferSource();
    const volume = audio.createGain();
    volume.gain.value = clip ? .45 : .65;
    source.buffer = buffer;
    source.loop = duration > 0 && Boolean(clip);
    source.connect(volume);
    volume.connect(audio.destination);
    source.onended = () => {
      source.disconnect();
      volume.disconnect();
      if (playing === source) playing = null;
    };
    source.start(0);
    if (duration) source.stop(audio.currentTime + duration - elapsed);
    playing = source;
    return true;
  }

  window.HonestiSound = {
    unlock() {
      if (!enabled()) return;
      void resume().then(audio => {
        if (audio && enabled()) for (const slot of effectSlots) void customClip(slot, audio);
      });
    },
    play(slot, duration) { void play(slot, duration).catch(() => {}); },
    stop,
  };
  if (effectSlots.length) {
    document.addEventListener('pointerdown', window.HonestiSound.unlock, { passive: true, capture: true });
  }
  document.addEventListener('honesti-sound-change', () => {
    if (enabled()) {
      prefetch();
      startBackground();
    } else {
      background?.pause();
      stop();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      rememberPosition();
      background?.pause();
      stop();
    } else startBackground();
  });
  window.addEventListener('pagehide', () => {
    rememberPosition();
    stop();
    background?.pause();
  });
  prefetch();

  function validateFile(file) {
    if (!file) throw Error('Выберите аудиофайл.');
    if (!file.size || file.size > fileLimit) throw Error('Размер файла должен быть от 1 байта до 2 МБ.');
  }

  async function encodeFile(file) {
    const audio = getContext();
    if (audio) {
      try { await audio.decodeAudioData(await file.arrayBuffer()); }
      catch { throw Error('Не удалось прочитать аудио. Попробуйте выбрать другой файл.'); }
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(Error('Не удалось прочитать файл.'));
      reader.readAsDataURL(file);
    });
  }

  async function saveSound(slot, data) {
    await loadSettings();
    const response = await fetch('/api/admin/sounds', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': window.Telegram?.WebApp?.initData || '',
      },
      body: JSON.stringify({ slot, data }),
    });
    const settings = await response.json();
    if (!response.ok) throw Error(settings.error || 'Не удалось сохранить звук.');
    trackVersion = settings.trackVersion || '';
    if (settings.custom.includes(slot)) custom.add(slot);
    else custom.delete(slot);
    stop();
    downloads.delete(slot);
    decoded.delete(slot);
    if (data) {
      const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
      downloads.set(slot, Promise.resolve(bytes.buffer));
      if (slot !== 'music' && enabled() && context) void customClip(slot, context);
    }
    if (slot === 'cart' || slot === 'music') updateBackground(slot);
  }

  const refreshEditors = [];
  for (const editor of document.querySelectorAll('[data-sound-settings]')) {
    for (const slot of editor.dataset.soundSettings.split(' ')) {
      const form = document.createElement('form');
      form.innerHTML = `
        <label>${labels[slot]}
          <input type="file" name="file" accept="audio/mpeg,audio/wav,audio/ogg,audio/mp4,.mp3,.wav,.ogg,.m4a">
        </label>
        <p data-current-sound></p>
        <div class="sound-actions">
          <button type="submit">Загрузить</button>
          <button type="button" data-preview>Прослушать</button>
          <button type="button" data-reset disabled>${hasDefault(slot) ? 'Вернуть стандартный' : 'Убрать звук'}</button>
        </div>
        <p role="status"></p>`;
      editor.append(form);

      const file = form.elements.file;
      const status = form.querySelector('[role="status"]');
      const preview = form.querySelector('[data-preview]');
      const reset = form.querySelector('[data-reset]');
      let busy = false;

      function update() {
        form.querySelector('[data-current-sound]').textContent = custom.has(slot) ? 'Загружен ваш звук' :
          hasDefault(slot) ? 'Стандартный звук' :
          slot === 'music' && custom.has('cart') ? 'При входе играет загруженный звук корзины' : 'Звук не задан';
        for (const button of form.querySelectorAll('button')) button.disabled = busy;
        preview.disabled = busy || (!file.files.length && !hasDefault(slot) && !custom.has(slot));
        reset.disabled = busy || !custom.has(slot);
        file.disabled = busy;
      }

      async function change(data) {
        busy = true;
        update();
        status.textContent = 'Сохраняем…';
        try {
          await saveSound(slot, await data());
          form.reset();
          status.textContent = 'Сохранено.';
          for (const refresh of refreshEditors) refresh();
        } catch (error) { status.textContent = error.message; }
        finally { busy = false; update(); }
      }

      file.addEventListener('change', update);
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (busy) return;
        const selected = file.files[0];
        try { validateFile(selected); }
        catch (error) { status.textContent = error.message; return; }
        void change(() => encodeFile(selected));
      });
      reset.addEventListener('click', () => { if (!busy) void change(() => null); });
      preview.addEventListener('click', async () => {
        const selected = file.files[0];
        status.textContent = '';
        try {
          if (selected) validateFile(selected);
          if (selected || custom.has(slot)) {
            playMedia(slot, selected, 0, status);
          } else if (!await play(slot, 0, true)) {
            status.textContent = 'Не удалось воспроизвести звук.';
          }
        } catch { status.textContent = 'Не удалось воспроизвести этот файл.'; }
      });
      update();
      refreshEditors.push(update);
      void loadSettings().then(update);
    }
  }
})();
