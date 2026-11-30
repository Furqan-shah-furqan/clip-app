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
  request('/api/accounts').then(({accounts}) => {
    const labels = accounts.map(account => {
      const platform = {YOUTUBE: 'YouTube', INSTAGRAM: 'Instagram'}[account.platform] || account.platform;
      return account.platformUsername ? platform + ': ' + account.platformUsername : platform;
    });
    connections.textContent = labels.join(', ') || 'No connected accounts.';
  }).catch(() => { connections.textContent = 'Could not load connected accounts.'; });
})();
