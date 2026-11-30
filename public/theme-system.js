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
      button.classList.add('ui-theme-toggle');
      button.setAttribute('role','switch');
      button.setAttribute('aria-checked',String(dark));
      button.setAttribute('aria-label','Night mode');
      button.title = dark ? 'Switch to day mode' : 'Switch to night mode';
      if (!button.querySelector('.ui-theme-icons')) {
        button.innerHTML = `<span class="ui-theme-icons" aria-hidden="true">
          <svg class="ui-theme-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>
          </svg>
          <svg class="ui-theme-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20.9 13.35A9 9 0 0 1 10.65 3.1 9 9 0 1 0 20.9 13.35Z"/>
          </svg>
        </span>`;
      }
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
