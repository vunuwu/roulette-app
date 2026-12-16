(() => {
  const endpoint = new URL('/api/weather', document.currentScript.src);
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('honestistore-weather') : null;
  const modes = ['snow', 'blizzard', 'clear', 'rain'];
  const canvas = document.getElementById('snow');
  const ctx = canvas?.getContext('2d');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const pollMs = 15000;
  const random = (min, max) => min + Math.random() * (max - min);
  let weather = '', serverTime = 0, timer = 0, pending = false;
  let width = 0, height = 0, flakes = [], frame = 0, previous = 0;
  let color = '226,248,255';

  function draw() {
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    for (const flake of flakes) {
      ctx.beginPath();
      if (weather === 'rain') {
        ctx.strokeStyle = 'rgba(155,204,235,' + flake.opacity + ')';
        ctx.lineWidth = 1;
        ctx.moveTo(flake.x, flake.y);
        ctx.lineTo(flake.x - 3, flake.y + 10);
        ctx.stroke();
      } else {
        ctx.fillStyle = 'rgba(' + color + ',' + flake.opacity + ')';
        ctx.arc(flake.x, flake.y, flake.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  function tick(now) {
    const dt = previous ? Math.min((now - previous) / 1000, .05) : 0;
    previous = now;
    for (const flake of flakes) {
      flake.phase += dt * .55;
      flake.x += (Math.sin(flake.phase) * 5 + (weather === 'blizzard' ? 28 : weather === 'rain' ? -15 : 0)) * dt;
      flake.y += flake.speed * (weather === 'rain' ? 4 : weather === 'blizzard' ? 1.6 : 1) * dt;
      if (flake.y > height + 5) { flake.y = -5; flake.x = random(0, width); }
      if (flake.x < -5) flake.x = width + 5;
      else if (flake.x > width + 5) flake.x = -5;
    }
    draw();
    frame = requestAnimationFrame(tick);
  }

  function updateMotion() {
    cancelAnimationFrame(frame);
    frame = 0;
    previous = 0;
    if (ctx && weather && weather !== 'clear' && !motion.matches && !document.hidden) {
      frame = requestAnimationFrame(tick);
    }
  }

  function resize() {
    if (!ctx) return;
    width = innerWidth;
    height = innerHeight;
    const scale = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    color = getComputedStyle(document.documentElement).getPropertyValue('--flake').trim() || '226,248,255';
    const density = weather === 'clear' ? .12 : weather === 'blizzard' ? 1.5 : weather === 'rain' ? .8 : 1;
    const count = Math.round(Math.min(180, Math.max(32, width * height / 5200)) * density);
    flakes = weather ? Array.from({ length: count }, () => ({
      x: random(0, width), y: random(0, height), r: random(.6, 2.6),
      speed: random(10, 30), phase: random(0, 6.28), opacity: random(.3, .8)
    })) : [];
    draw();
    updateMotion();
  }

  function schedule(delay = pollMs) {
    clearTimeout(timer);
    if (!document.hidden) timer = setTimeout(refresh, delay);
  }

  function apply(snapshot) {
    if (!modes.includes(snapshot?.weather) || !Number.isFinite(snapshot.serverTime) || snapshot.serverTime < serverTime) return false;
    serverTime = snapshot.serverTime;
    if (snapshot.weather !== weather) {
      weather = snapshot.weather;
      document.body.dataset.weather = weather;
      resize();
    }
    const untilChange = Number.isFinite(snapshot.nextChange) ? snapshot.nextChange - serverTime : pollMs;
    schedule(Math.min(pollMs, Math.max(250, untilChange)));
    return true;
  }

  async function refresh() {
    if (pending || document.hidden) return;
    pending = true;
    try {
      const response = await fetch(endpoint, {
        cache: 'no-store', credentials: 'omit', signal: globalThis.AbortSignal?.timeout?.(8000)
      });
      if (!response.ok || !apply(await response.json())) schedule();
    } catch {
      schedule();
    } finally {
      pending = false;
    }
  }

  window.syncHonestiWeather = snapshot => {
    if (apply(snapshot)) channel?.postMessage(snapshot);
  };
  channel?.addEventListener('message', event => apply(event.data));
  addEventListener('resize', resize);
  addEventListener('pageshow', refresh);
  document.addEventListener('visibilitychange', () => {
    updateMotion();
    if (document.hidden) clearTimeout(timer);
    else refresh();
  });
  if (motion.addEventListener) motion.addEventListener('change', updateMotion);
  else motion.addListener?.(updateMotion);
  refresh();
})();
