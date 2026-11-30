/* Shared chrome; page controllers retain their form and media behavior. */
(() => {
  const publicPage = ['welcome.html','support.html','terms.html','privacy.html','data-deletion.html'].includes(location.pathname.split('/').pop());
  if (publicPage) {
    const header = document.querySelector('body > header');
    if (header && !header.classList.contains('info-header')) {
      header.className = 'ui-public-header';
      header.innerHTML = '<a class="ui-brand" href="/welcome.html">ClipFlow Studio</a><nav aria-label="Public pages"><a href="/welcome.html">About</a><a href="/support.html">Support</a><a href="/account.html">Sign in</a><button id="publicThemeButton" type="button">Night mode</button></nav>';
    }
  }
  const sidebar = document.getElementById('workspaceSidebar');
  if (sidebar && !sidebar.querySelector('[data-ui-theme]')) {
    const button = document.createElement('button'); button.type = 'button'; button.dataset.uiTheme = 'true'; button.className = 'ui-theme-toggle';
    sidebar.append(button);
  }
  if(sidebar) {
    for(const button of document.querySelectorAll('#themeSwitchBtn,#themeButton,#publicThemeButton')) {
      if(!sidebar.contains(button)) sidebar.append(button);
    }
    const fallback=sidebar.querySelector('[data-ui-theme]');
    if(sidebar.querySelector('#themeSwitchBtn,#themeButton,#publicThemeButton')) fallback?.remove();
  }
  document.addEventListener('keydown', () => { document.body.dataset.inputMode = 'keyboard'; }, true);
  document.addEventListener('pointerdown', () => { document.body.dataset.inputMode = 'pointer'; }, true);
  const processed = new WeakSet();
  function decorate() {
    for (const metadata of document.querySelectorAll('.live-text,.selected-clip-meta,.creator-upload-meta,.meta-chip,.ce-status-chip')) {
      for (const node of metadata.childNodes) if(node.nodeType === Node.TEXT_NODE && node.textContent.includes(' · ')) node.textContent=node.textContent.replaceAll(' · ', ', ');
    }
    for (const button of document.querySelectorAll('button')) {
      if (processed.has(button)) continue;
      processed.add(button);
      const walker=document.createTreeWalker(button,NodeFilter.SHOW_TEXT);
      while(walker.nextNode()) walker.currentNode.textContent=walker.currentNode.textContent.replace(/[→↗]/g,'').replace(/\s+·\s+/g,', ');
    }
    for (const video of document.querySelectorAll('.creator-generated-preview,.smart-clip-media video,#selectedClipVideo')) {
      let frame = video.parentElement;
      if (processed.has(video) || frame.closest('.ce-preview-shell')) continue;
      if (video.classList.contains('creator-generated-preview')) { frame=document.createElement('div'); video.before(frame);frame.append(video); }
      processed.add(video); frame.classList.add('ui-preview-frame');
      const tag = document.createElement('span'); tag.className = 'ui-preview-tag'; tag.textContent = '9:16 HD'; frame.append(tag);
    }
    for (const label of document.querySelectorAll('.eyebrow,.ce-kicker,.section-eyebrow,.card-eyebrow,.brand-kicker,.stat-label,.field-label,.field > span,.selected-clip-label,.meta-status-tag')) {
      if (label.childElementCount || processed.has(label)) continue;
      processed.add(label); const text = label.textContent.trim();
      if (text === text.toUpperCase()) label.textContent = text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
    }
  }
  decorate();
  new MutationObserver(records => { if (records.some(record => record.addedNodes.length)) decorate(); }).observe(document.body, { childList:true, subtree:true });
  document.dispatchEvent(new Event('clipflow-theme-sync'));
})();
