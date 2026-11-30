/* One persisted preference across the Studio, editor, account and public pages. */
(() => {
  let syncing = false;
  function sync() {
    if (syncing) return;
    syncing = true;
    let dark = false;
    try {
      const saved = localStorage.getItem('clipflow-theme');
      dark = saved === 'dark';
      // Legacy page controls read the same preference when they initialize.
      if (saved === null) localStorage.setItem('clipflow-theme', 'light');
    } catch {}
    for (const node of [document.documentElement, document.body]) {
      node.classList.toggle('theme-dark', dark);
      node.classList.toggle('theme-light', !dark);
      if (node.dataset.cfTheme !== (dark ? 'dark' : 'light')) node.dataset.cfTheme = dark ? 'dark' : 'light';
    }
    for (const button of document.querySelectorAll('#themeSwitchBtn,#themeButton,#publicThemeButton,[data-ui-theme]')) {
      button.classList.add('ui-theme-toggle'); button.setAttribute('role','switch'); button.setAttribute('aria-checked',String(dark)); button.setAttribute('aria-label','Night mode');
      button.innerHTML = `<span class="ui-theme-track" aria-hidden="true"></span><span>${dark ? 'Night mode' : 'Day mode'}</span>`;
    }
    syncing = false;
  }
  sync();
  // One capture handler owns the preference, avoiding duplicate legacy page toggles.
  document.addEventListener('click', event => {
    if (!event.target.closest('#themeSwitchBtn,#themeButton,#publicThemeButton,[data-ui-theme]')) return;
    event.preventDefault(); event.stopImmediatePropagation();
    try { localStorage.setItem('clipflow-theme',document.body.dataset.cfTheme === 'dark' ? 'light' : 'dark'); } catch {}
    sync();
  }, true);
  document.addEventListener('clipflow-theme-sync',sync);
  addEventListener('storage', event => { if (event.key === 'clipflow-theme') sync(); });
})();
