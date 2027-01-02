(() => {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  for (const header of document.querySelectorAll('.store-header, .page-header, .games-page nav')) {
    let frame = 0;
    let pointerX;
    function moveReflection(event) {
      if (reducedMotion.matches) return;
      pointerX = event.clientX;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const bounds = header.getBoundingClientRect();
        if (!bounds.width || reducedMotion.matches) return;
        const position = Math.min(1, Math.max(0, (pointerX - bounds.left) / bounds.width));
        header.style.setProperty('--reflection', position * 100 + '%');
      });
    }
    header.addEventListener('pointermove', moveReflection, { passive: true });
    header.addEventListener('pointerdown', moveReflection, { passive: true });
  }

  function positionLight(event) {
    if (reducedMotion.matches || !(event.target instanceof Element)) return;
    const control = event.target.closest('.water-control:not(:disabled)');
    if (!control || (event.relatedTarget instanceof Node && control.contains(event.relatedTarget))) return;
    const { left, top, width, height } = control.getBoundingClientRect();
    if (!width || !height) return;
    control.style.setProperty('--glass-light-x', `${(event.clientX - left) / width * 100}%`);
    control.style.setProperty('--glass-light-y', `${(event.clientY - top) / height * 100}%`);
  }

  document.addEventListener('pointerover', positionLight, { passive: true });
  document.addEventListener('pointerdown', positionLight, { passive: true });
  if (!window.ResizeObserver) return;

  for (const track of document.querySelectorAll('.glass-track')) {
    const lens = document.createElement('span');
    lens.className = 'glass-lens';
    lens.setAttribute('aria-hidden', 'true');
    track.prepend(lens);
    const paint = window.mountHonestiGlass?.(track, lens);

    let activeButton;
    let lastSize;
    let animation;
    let scheduled = false;

    function schedule() {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(positionLens);
    }

    const resize = new ResizeObserver(schedule);
    resize.observe(track);

    function positionLens() {
      scheduled = false;
      const selected = track.querySelector(':scope > button[aria-pressed="true"]:not([hidden])');
      const changed = selected !== activeButton;
      if (changed) {
        if (activeButton) resize.unobserve(activeButton);
        if (selected) resize.observe(selected);
        activeButton = selected;
      }

      if (!selected?.offsetWidth) {
        animation?.cancel();
        track.removeAttribute('data-glass-ready');
        lastSize = undefined;
        paint?.();
        return;
      }

      const x = selected.offsetLeft;
      const y = selected.offsetTop;
      const width = selected.offsetWidth;
      const height = selected.offsetHeight;
      const size = `${x},${y},${width},${height}`;
      if (size === lastSize) {
        paint?.();
        return;
      }

      const target = `translate(${x}px, ${y}px)`;
      let keyframes;
      if (lastSize && changed && !reducedMotion.matches && lens.animate) {
        const from = lens.getBoundingClientRect();
        const bounds = track.getBoundingClientRect();
        const left = from.left - bounds.left - track.clientLeft + track.scrollLeft;
        const top = from.top - bounds.top - track.clientTop + track.scrollTop;
        const fromCenter = left + from.width / 2;
        const travel = x + width / 2 - fromCenter;
        const stretch = 1 + Math.min(.12, Math.abs(travel) / width * .12);
        const middleX = fromCenter + travel * .65 - width * stretch / 2;
        const middleY = (top + y) / 2 + height * .03;
        keyframes = [
          { transform: `translate(${left}px, ${top}px) scale(${from.width / width}, ${from.height / height})` },
          { transform: `translate(${middleX}px, ${middleY}px) scale(${stretch}, .94)`, offset: .65 },
          { transform: target },
        ];
      }

      animation?.cancel();
      lens.style.width = `${width}px`;
      lens.style.height = `${height}px`;
      lens.style.transform = target;
      track.setAttribute('data-glass-ready', '');
      lastSize = size;

      if (keyframes) {
        animation = lens.animate(keyframes, {
          duration: 420,
          easing: 'cubic-bezier(.22, 1, .32, 1)',
        });
      }
      paint?.();
    }

    const changes = new MutationObserver(schedule);
    changes.observe(track, { childList: true, subtree: true, attributeFilter: ['aria-pressed', 'hidden'] });
    reducedMotion.addEventListener?.('change', () => animation?.cancel());
    document.fonts?.ready.then(schedule);
    schedule();
  }
})();
