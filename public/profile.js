(() => {
  const form = document.getElementById('profileForm');
  const fields = document.getElementById('profileFields');
  const nameInput = document.getElementById('displayName');
  const fileInput = document.getElementById('profilePhotoFile');
  const photo = document.getElementById('profilePhoto');
  const initials = document.getElementById('profileInitials');
  const removePhoto = document.getElementById('removePhoto');
  const status = document.getElementById('profileStatus');
  let pendingPhoto;

  async function request(path, options) {
    const response = await fetch(path, options);
    if (response.status === 401) {
      location.replace('/account.html');
      throw new Error('Sign in to continue.');
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not complete the profile request.');
    return data;
  }

  function showPhoto(src) {
    if (src) photo.src = src;
    else photo.removeAttribute('src');
    photo.hidden = !src;
    initials.hidden = Boolean(src);
    removePhoto.hidden = !src;
  }

  function renderProfile(profile) {
    nameInput.value = profile.name || '';
    document.getElementById('profileName').textContent = profile.name || 'Your profile';
    document.getElementById('profileEmail').textContent = profile.email || '';
    initials.textContent = (profile.name || profile.email || 'CF').split(/\s+/)
      .slice(0, 2).map(part => Array.from(part)[0]).join('').toUpperCase();
    showPhoto(profile.avatarData);
    pendingPhoto = undefined;
  }

  async function resizePhoto(file) {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) {
      throw new Error('Choose a JPEG, PNG, or WebP image up to 10 MB.');
    }
    const bitmap = await createImageBitmap(file);
    try {
      const size = Math.min(bitmap.width, bitmap.height);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 256;
      const context = canvas.getContext('2d');
      context.fillStyle = getComputedStyle(document.body).getPropertyValue('--cf-surface').trim();
      context.fillRect(0, 0, 256, 256);
      context.drawImage(bitmap, (bitmap.width - size) / 2, (bitmap.height - size) / 2, size, size, 0, 0, 256, 256);
      return canvas.toDataURL('image/jpeg', .85);
    } finally {
      bitmap.close();
    }
  }

  document.getElementById('choosePhoto').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const [file] = fileInput.files;
    if (!file) return;
    fields.disabled = true;
    try {
      pendingPhoto = await resizePhoto(file);
      showPhoto(pendingPhoto);
      status.textContent = 'Photo ready. Save changes to update your profile.';
    } catch (error) {
      status.textContent = error instanceof DOMException ? 'This image could not be opened. Choose another photo.' : error.message;
    } finally {
      fields.disabled = false;
      fileInput.value = '';
    }
  });
  removePhoto.addEventListener('click', () => {
    pendingPhoto = null;
    showPhoto(null);
    status.textContent = 'Save changes to remove your photo.';
    document.getElementById('choosePhoto').focus();
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    fields.disabled = true;
    status.textContent = 'Saving…';
    try {
      const {profile} = await request('/api/customer/profile', {
        method: 'PATCH',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name: nameInput.value, avatarData: pendingPhoto}),
      });
      renderProfile(profile);
      status.textContent = 'Profile saved.';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      fields.disabled = false;
    }
  });

  request('/api/customer/profile').then(({profile}) => {
    renderProfile(profile);
    fields.disabled = false;
  }).catch(error => { status.textContent = error.message; });

  const connections = document.getElementById('profileConnections');
  const manageConnections = document.getElementById('manageConnections');
  const connectionPanel = document.getElementById('connectionPanel');
  const connectionStatus = document.getElementById('connectionStatus');
  const platformNames = {INSTAGRAM: 'Instagram', YOUTUBE: 'YouTube'};
  let connectedAccounts = [];

  function setConnectionsOpen(open) {
    manageConnections.setAttribute('aria-expanded', String(open));
    connectionPanel.inert = !open;
  }

  manageConnections.addEventListener('click', () => setConnectionsOpen(connectionPanel.inert));
  if (location.hash === '#connectionPanel') setConnectionsOpen(true);

  function renderAccounts() {
    connections.textContent = connectedAccounts.map(account =>
      account.platformUsername ? platformNames[account.platform] + ': ' + account.platformUsername : platformNames[account.platform]
    ).join(', ') || 'No connected accounts.';

    for (const tile of connectionPanel.querySelectorAll('[data-platform]')) {
      const platform = tile.dataset.platform;
      const accounts = connectedAccounts.filter(account => account.platform === platform);
      const accountRows = accounts.length ? accounts : [null];
      tile.replaceChildren(...accountRows.map(account => {
        const row = document.createElement('div');
        const label = document.createElement('p');
        label.className = 'muted';
        label.textContent = account ? account.platformUsername || 'Connected account' : 'Not connected';
        const actions = document.createElement('div');
        actions.className = 'profile-connection-actions';
        const connect = document.createElement('a');
        connect.className = 'connection-button';
        connect.href = '/api/auth/' + platform.toLowerCase() + '?returnTo=' + encodeURIComponent('/profile.html#connectionPanel');
        connect.textContent = account ? 'Reconnect' : 'Connect';
        connect.setAttribute('aria-label', connect.textContent + ' ' + platformNames[platform]);
        actions.append(connect);
        if (account) {
          const disconnect = document.createElement('button');
          disconnect.type = 'button';
          disconnect.textContent = 'Disconnect';
          disconnect.setAttribute('aria-label', 'Disconnect ' + platformNames[platform] + ' account ' + label.textContent);
          disconnect.addEventListener('click', async () => {
            if (!confirm('Disconnect this account? Its ClipFlow schedules will be removed. Published posts remain.')) return;
            const previouslyDisabled = [...connectionPanel.querySelectorAll('button')];
            previouslyDisabled.forEach(button => { button.disabled = true; });
            connectionStatus.textContent = 'Disconnecting…';
            try {
              await request('/api/accounts/' + encodeURIComponent(account.id), {method: 'DELETE'});
              if (localStorage.getItem('clipflow-selected-publish-account-id') === account.id) {
                localStorage.removeItem('clipflow-selected-publish-account-id');
              }
              connectedAccounts = connectedAccounts.filter(connected => connected.id !== account.id);
              renderAccounts();
              if (!connectionPanel.inert) tile.querySelector('a').focus();
              connectionStatus.textContent = platformNames[platform] + ' account disconnected.';
            } catch (error) {
              connectionStatus.textContent = error.message;
              previouslyDisabled.forEach(button => { button.disabled = false; });
              if (!connectionPanel.inert) disconnect.focus();
            }
          });
          actions.append(disconnect);
        }
        row.append(label, actions);
        return row;
      }));
    }
  }

  request('/api/accounts').then(({accounts}) => {
    connectedAccounts = accounts.filter(account => Object.hasOwn(platformNames, account.platform));
    renderAccounts();
  }).catch(() => {
    connections.textContent = 'Could not load connected accounts.';
    connectionStatus.textContent = 'Reload the page to try again.';
  });
})();
