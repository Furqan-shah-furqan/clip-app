(() => {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const hover = matchMedia('(hover: hover) and (pointer: fine)');
  const actions = 'button:not(.workspace-sidebar-scrim), summary, [role="button"], a:is(.primary,.public-primary,.public-secondary,.connection-button,.cf-back-control,.creator-home-link,.workspace-sidebar-link,.source-preview-label,.cf-icon-control,.customer-primary), .cf-settings-links a';
  const ripples = new WeakMap();
  const findAction = event => event.composedPath().find(node => node instanceof HTMLElement && node.matches(actions));
  const enabled = action => action && !action.matches(':disabled,[aria-disabled="true"]');
  const dropdown = 'summary, [aria-haspopup="menu"], [aria-haspopup="listbox"], .cf-select-trigger, .cf-select-option, .cf-settings-links';

  // Keep all three controls in one row, including when Studio moves them into its sidebar.
  const theme = document.querySelector('.ui-theme-toggle');
  const navigation = document.querySelector('.cf-navigation');
  if (theme && navigation) {
    const row = document.createElement('div');
    row.className = 'ui-control-row';
    theme.before(row);
    row.append(theme, navigation);
  }

  function createRipple(action, point) {
    if (!enabled(action) || reduced.matches || !action.animate) return;
    const rect = action.getBoundingClientRect();
    const {clientWidth: width, clientHeight: height} = action;
    if (!rect.width || !rect.height || !width || !height) return;
    const x = point ? (point.clientX - rect.left) * width / rect.width : width / 2;
    const y = point ? (point.clientY - rect.top) * height / rect.height : height / 2;
    const size = Math.max(width, height);
    const scale = 2 * Math.hypot(Math.max(x, width - x), Math.max(y, height - y)) / size;
    if (getComputedStyle(action).position === 'static') action.classList.add('ui-ripple-origin');

    const clip = document.createElement('span');
    clip.className = 'ui-ripple-clip';
    clip.setAttribute('aria-hidden', 'true');
    const dot = document.createElement('span');
    dot.className = 'ui-ripple-dot';
    Object.assign(dot.style, {
      left: `${x - size / 2}px`,
      top: `${y - size / 2}px`,
      width: `${size}px`,
      height: `${size}px`,
    });
    clip.append(dot);
    action.append(clip);
    ripples.set(action, clip);

    const animation = dot.animate([
      {transform: 'scale(0)', opacity: .3},
      {transform: `scale(${scale})`, opacity: 0},
    ], {duration: 600, easing: 'ease-out'});
    const remove = () => {
      clip.remove();
      if (ripples.get(action) === clip) ripples.delete(action);
    };
    animation.finished.then(remove, remove);
  }

  document.addEventListener('pointerdown', event => {
    if (event.button === 0 && event.isPrimary) createRipple(findAction(event), event);
  }, {passive: true, capture: true});

  window.addEventListener('click', event => {
    const action = findAction(event);
    if (!enabled(action)) return;
    if (!event.detail && event.isTrusted) createRipple(action);
    const clip = ripples.get(action);
    // Some controls replace their label or icon while processing the click.
    if (clip) queueMicrotask(() => {
      if (!clip.isConnected && action.isConnected && ripples.get(action) === clip) action.append(clip);
    });
  }, true);

  document.addEventListener('pointerover', event => {
    if (!hover.matches || reduced.matches) return;
    const action = findAction(event);
    if (!enabled(action) || (event.relatedTarget instanceof Node && action.contains(event.relatedTarget))) return;
    if (action.closest(dropdown) || action.matches('.creator-pick')) return;
    if (getComputedStyle(action).position === 'static') action.classList.add('ui-ripple-origin');

    let sweep = action.querySelector(':scope > .ui-hover-sweep');
    if (!sweep) {
      sweep = document.createElement('span');
      sweep.className = 'ui-hover-sweep';
      sweep.setAttribute('aria-hidden', 'true');
      action.append(sweep);
      // Resolve the offscreen position before starting the first sweep.
      getComputedStyle(sweep, '::before').transform;
      sweep.classList.add('is-ready');
    }
    // Adapt the Uiverse btn-17 label roll without replacing existing controls.
    for (const node of [...action.childNodes]) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
        const label = document.createElement('span');
        label.className = 'ui-hover-label';
        node.before(label);
        label.append(node);
      }
    }
    for (const label of action.children) {
      if (!label.matches('span, svg, strong, small, img') || label.matches('.ui-hover-sweep, .ui-ripple-clip, .creator-notification-count, [hidden]')) continue;
      label.animate([
        {translate: '0 0', clipPath: 'inset(0 0 0 0)'},
        {translate: '0 80%', clipPath: 'inset(0 0 80% 0)', offset: .5},
        {translate: '0 -80%', clipPath: 'inset(80% 0 0 0)', offset: .51},
        {translate: '0 0', clipPath: 'inset(0 0 0 0)'},
      ], {duration: 300});
    }
  }, {passive: true});
})();
