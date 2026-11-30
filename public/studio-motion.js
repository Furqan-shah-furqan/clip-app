(() => {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const actions = 'button, summary, [role="button"], a:is(.primary,.public-primary,.public-secondary,.connection-button,.cf-back-control,.creator-home-link,.source-preview-label)';
  const ripples = new WeakMap();
  const findAction = event => event.composedPath().find(node => node instanceof HTMLElement && node.matches(actions));

  document.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || reduced.matches) return;
    const action = findAction(event);
    if (!action || action.matches(':disabled,[aria-disabled="true"]')) return;
    const rect = action.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = (event.clientX - rect.left) * action.offsetWidth / rect.width;
    const y = (event.clientY - rect.top) * action.offsetHeight / rect.height;
    const radius = Math.hypot(Math.max(x, action.offsetWidth - x), Math.max(y, action.offsetHeight - y));

    if (getComputedStyle(action).position === 'static') action.classList.add('ui-ripple-origin');
    const clip = document.createElement('span');
    clip.className = 'ui-ripple-clip';
    clip.setAttribute('aria-hidden', 'true');
    const dot = document.createElement('span');
    dot.className = 'ui-ripple-dot';
    Object.assign(dot.style, {
      left: `${x - radius}px`,
      top: `${y - radius}px`,
      width: `${radius * 2}px`,
      height: `${radius * 2}px`,
    });
    clip.append(dot);
    action.append(clip);
    ripples.set(action, clip);
    const animation = dot.animate([
      {transform: 'scale(0)', opacity: .24},
      {transform: 'scale(.72)', opacity: .16, offset: .62},
      {transform: 'scale(1)', opacity: 0},
    ], {duration: 760, easing: 'ease-out'});
    const removeRipple = () => {
      clip.remove();
      if (ripples.get(action) === clip) ripples.delete(action);
      if (!action.querySelector(':scope > .ui-ripple-clip')) action.classList.remove('ui-ripple-origin');
    };
    animation.finished.then(removeRipple, removeRipple);
  }, {passive: true, capture: true});

  document.addEventListener('click', event => {
    if (!event.detail) return;
    const action = findAction(event);
    const clip = ripples.get(action);
    // Controls can replace their label or icon during the click.
    if (clip && !clip.isConnected && action.isConnected) action.append(clip);
  });
})();
