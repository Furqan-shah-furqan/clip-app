(() => {
  const form = document.getElementById("creatorForm");
  if (!form) return;
  const input = document.getElementById("creatorUrl");
  const submit = document.getElementById("addCreatorButton");
  const status = document.getElementById("creatorStatus");
  const setup = document.getElementById("creatorSetup");
  const list = document.getElementById("creatorList");
  const picker = document.getElementById("creatorPicker");
  const pagination = document.getElementById("creatorPagination");
  const previous = document.getElementById("creatorPrev");
  const next = document.getElementById("creatorNext");
  const pageLabel = document.getElementById("creatorPage");
  const count = document.getElementById("creatorCount");
  let channels = [];
  let accounts = [];
  let page = 0;
  previous.onclick = () => selectCreator(page - 1);
  next.onclick = () => selectCreator(page + 1);
  let setupReady = true;

  const request = async (url, options = {}) => {
    const response = await fetch(url, {
      credentials: "same-origin",
      ...options,
      headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...(options.headers || {}) },
    });
    let data = {};
    try { data = await response.json(); } catch { /* response may be empty */ }
    if (!response.ok) {
      const error = new Error(data.error || `Request failed (${response.status})`);
      Object.assign(error, data);
      throw error;
    }
    return data;
  };
  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const escapeUrl = value => {
    try {
      const url = new URL(value);
      return ["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "www.youtu.be"].includes(url.hostname.toLowerCase()) ? url.href : "#";
    } catch { return "#"; }
  };
  const safeImageUrl = value => {
    try { const url = new URL(value); return url.protocol === "https:" ? url.href : "/favicon.ico"; }
    catch { return "/favicon.ico"; }
  };
  const dateLabel = value => {
    if (!value) return "Recently detected";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "Recently detected" : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  };
  const jobLabel = video => {
    const state = video.generationJob?.status || video.status;
    if (video.isLiveCapture && !["COMPLETED", "FAILED", "CANCELLED"].includes(state)) {
      if (video.generationJob?.stage?.startsWith("Recording a ")) return "Recording live section";
      if (video.generationJob?.stage?.startsWith("Connecting to the creator")) return "Connecting to live";
    }
    return ({ QUEUED: "Queued", QUEUEING: "Waiting for queue", TRANSCRIBING: "Finding moments", ANALYZING: "Finding moments", SELECTING_MOMENTS: "Selecting clips", DOWNLOADING: "Downloading", RENDERING: "Rendering clips", FINALIZING: "Finishing clips", AWAITING_UPLOAD: "Source upload needed", COMPLETED: "Clips ready", FAILED: "Generation failed", CANCELLED: "Cancelled" })[state] || "Queued";
  };
  const renderUpload = video => {
    const row = make("div", "creator-upload");
    const left = make("div", "creator-upload-copy");
    const link = make("a", "creator-upload-title", video.title || "New upload");
    link.href = escapeUrl(video.videoUrl);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    left.append(link, make("p", "creator-upload-meta", `${video.isLiveCapture ? "Live section" : "Uploaded"} ${dateLabel(video.publishedAt)}`));
    const right = make("div");
    const state = video.generationJob?.status || video.status;
    const stateLabel = make("span", "creator-upload-status", jobLabel(video));
    stateLabel.dataset.status = state;
    right.append(stateLabel);
    if (state === "FAILED" && !video.isLiveCapture) {
      const retry = make("button", "creator-action", "Retry clips");
      retry.type = "button";
      retry.dataset.action = "retry-video";
      retry.dataset.channelId = video.creatorChannelId;
      retry.dataset.videoId = video.id;
      right.append(retry);
    }
    row.append(left, right);
    const message = video.generationJob?.errorMessage || video.errorMessage || (state === "AWAITING_UPLOAD" ? video.generationJob?.stage : "");
    if (message) row.append(make("p", "creator-channel-error", message));
    const clips = video.generationJob?.clips || [];
    if (clips.length) {
      const output = make("div", "creator-generated-clips");
      output.setAttribute("aria-label", "Generated clips");
      for (const [index, clip] of clips.entries()) {
        const card = make("article", "creator-generated-clip");
        const player = make("video", "creator-generated-preview");
        player.src = clip.downloadUrl;
        player.controls = true;
        player.preload = "metadata";
        player.playsInline = true;
        player.setAttribute("aria-label", `Preview ${clip.title || `clip ${index + 1}`}`);
        const title = make("span", "creator-generated-title", clip.title || `Clip ${index + 1}`);
        const download = make("a", "creator-generated-download", "Download");
        download.href = clip.downloadUrl;
        download.download = "";
        download.rel = "noopener noreferrer";
        card.append(player, title, download);
        output.append(card);
      }
      row.append(output);
    }
    return row;
  };
  const renderChannel = channel => {
    const card = make("article", "creator-channel-card");
    const head = make("div", "creator-channel-head");
    const avatar = make("img", "creator-avatar");
    avatar.alt = "";
    avatar.loading = "lazy";
    avatar.src = safeImageUrl(channel.thumbnailUrl);
    avatar.addEventListener("error", () => { avatar.hidden = true; }, { once: true });
    const title = make("div", "creator-channel-title");
    title.append(make("strong", "", channel.title));
    const channelLink = make("a", "", channel.channelUrl);
    channelLink.href = escapeUrl(channel.channelUrl);
    channelLink.target = "_blank";
    channelLink.rel = "noopener noreferrer";
    title.append(channelLink);
    const actions = make("div", "creator-channel-actions");
    const state = make("span", "creator-state", channel.active
      ? ({ ACTIVE: "Monitoring", PENDING: "Awaiting YouTube", ERROR: "Needs attention", UNSUBSCRIBING: "Updating" })[channel.subscriptionStatus] || "Connecting"
      : "Paused");
    state.dataset.state = channel.active ? channel.subscriptionStatus : "INACTIVE";
    actions.append(state);
    if (channel.active && channel.subscriptionStatus !== "ACTIVE") {
      const retry = make("button", "creator-action", "Retry connection");
      retry.type = "button";
      retry.dataset.action = "retry-connection";
      retry.dataset.channelId = channel.id;
      actions.append(retry);
    }
    const toggle = make("button", "creator-action", channel.active ? "Pause" : "Resume");
    toggle.type = "button";
    toggle.dataset.action = "toggle";
    toggle.dataset.channelId = channel.id;
    toggle.dataset.active = String(channel.active);
    actions.append(toggle);
    const remove = make("button", "creator-action", "Remove");
    remove.type = "button";
    remove.dataset.action = "remove";
    remove.dataset.channelId = channel.id;
    actions.append(remove);
    head.append(avatar, title, actions);
    card.append(head);

    const liveControls = make("div", "creator-live-controls");
    const liveToggle = make("button", "creator-action", channel.liveClippingEnabled ? "Live clips: on" : "Live clips: off");
    liveToggle.type = "button";
    liveToggle.dataset.action = "toggle-live";
    liveToggle.dataset.channelId = channel.id;
    liveToggle.dataset.active = String(Boolean(channel.liveClippingEnabled));
    liveToggle.setAttribute("aria-pressed", String(Boolean(channel.liveClippingEnabled)));
    const liveText = !channel.active ? "Monitoring paused" : !channel.liveClippingEnabled ? "Live clipping disabled"
      : ({ LIVE: "Live now, sampling short sections", UPCOMING: "Scheduled, waiting to start", ENDED: "Stream ended", ERROR: "Live check needs attention" })[channel.liveStatus] || "Waiting for a live stream";
    liveControls.append(liveToggle, make("span", channel.liveStatus === "LIVE" ? "creator-upload-meta live-badge" : "creator-upload-meta", liveText));
    const check = make('button', 'creator-action', 'Check live now'); check.type = 'button'; check.dataset.action = 'check-live'; check.dataset.channelId = channel.id;
    check.disabled = !channel.active || !channel.liveClippingEnabled; liveControls.append(check);
    if (channel.lastLiveCheckAt) liveControls.append(make('span','creator-upload-meta', `Last check: ${dateLabel(channel.lastLiveCheckAt)}`));
    card.append(liveControls);
    if (channel.liveError && channel.liveClippingEnabled) card.append(make("p", "creator-channel-error", channel.liveError));
    const automation = make('details', 'creator-auto-settings');
    automation.append(make('summary', '', channel.autoPostEnabled ? 'Auto-posting: on, Edit settings' : 'Auto-posting: off, Set up'));
    const autoForm = make('form', 'creator-auto-form');
    autoForm.dataset.autoChannel = channel.id;
    const enableLabel = make('label', 'creator-auto-check');
    const enable = make('input'); enable.type = 'checkbox'; enable.name = 'enabled'; enable.checked = Boolean(channel.autoPostEnabled);
    enableLabel.append(enable, document.createTextNode('Automatically post future clips'));
    autoForm.append(enableLabel);
    const settings = channel.autoPostSettings || {};
    const targets = make('fieldset', 'creator-auto-targets');
    targets.append(make('legend', '', 'Post to your connected accounts'));
    const supported = accounts.filter(account => ['YOUTUBE', 'INSTAGRAM'].includes(account.platform));
    for (const account of supported) {
      const label = make('label', 'creator-auto-check');
      const checkbox = make('input'); checkbox.type = 'checkbox'; checkbox.name = 'account'; checkbox.value = account.id;
      checkbox.checked = (settings.accountIds || []).includes(account.id);
      label.append(checkbox, document.createTextNode(`${account.platform === 'YOUTUBE' ? 'YouTube' : 'Instagram'}, ${account.platformUsername || account.platformUserId || 'Connected account'}`));
      targets.append(label);
    }
    if (!supported.length) targets.append(make('p', '', 'Connect YouTube or Instagram in Publishing first.'));
    autoForm.append(targets);
    const fields = make('div', 'creator-auto-fields');
    for (const [name, caption, options, value] of [
      ['visibility', 'YouTube visibility', [['private', 'Private'], ['unlisted', 'Unlisted'], ['public', 'Public']], settings.visibility || 'private'],
      ['intervalMinutes', 'Time between posts', [[15, '15 minutes'], [30, '30 minutes'], [60, '1 hour'], [180, '3 hours'], [360, '6 hours'], [1440, '1 day']], settings.intervalMinutes || 60],
    ]) {
      const label = make('label', '', caption);
      const select = make('select'); select.name = name;
      for (const [id, text] of options) { const option = make('option', '', text); option.value = String(id); select.append(option); }
      select.value = String(value); label.append(select); fields.append(label);
    }
    autoForm.append(fields, make('p', 'creator-upload-meta', 'Applies to new uploads and live clips generated after saving. Instagram posts are public. Changing settings cancels waiting posts; a post already uploading may finish.'));
    const autoActions = make('div', 'creator-auto-actions');
    const save = make('button', 'creator-action', 'Save auto-posting'); save.type = 'submit';
    const publishing = make('a', 'creator-action', 'Accounts & posting history'); publishing.href = '/publish.html';
    autoActions.append(save, publishing); autoForm.append(autoActions);
    automation.append(autoForm); card.append(automation);
    const test = make('details','creator-test'); test.append(make('summary','','Test with a video'));
    const testForm = make('form','creator-test-form'); testForm.dataset.testChannel = channel.id;
    const testInput = make('input'); testInput.type = 'url'; testInput.name = 'url'; testInput.required = true;
    testInput.placeholder = 'Video URL from this creator'; testInput.setAttribute('aria-label',`Test video URL for ${channel.title}`);
    const testButton = make('button','creator-primary','Run test'); testButton.type = 'submit';
    testForm.append(testInput,testButton,make('p','creator-upload-meta','Tests a 60-second excerpt and generates one clip. Saved auto-posting settings apply.'));
    test.append(testForm); card.append(test);
    if (channel.autoPostError) card.append(make('p', 'creator-channel-error', channel.autoPostError));

    if (channel.lastError) card.append(make("p", "creator-channel-error", channel.lastError));
    const activity = make("div", "creator-upload-list");
    const uploadsHeading = make("h3", "creator-upload-heading");
    uploadsHeading.append(make("span", "", channel.liveClippingEnabled ? "Recent activity" : "Recent new uploads"));
    const activityCount = channel.videos.length + (channel.activity?.length || 0);
    const uploadCount = make("span", "creator-upload-count", String(activityCount));
    uploadCount.setAttribute("aria-label", `${activityCount} recent activity entries`);
    uploadsHeading.append(uploadCount);
    activity.append(uploadsHeading);
    for (const event of channel.activity || []) {
      const entry = make('div','creator-activity-event');
      entry.append(make('strong','',event.stage),make('span','',event.message),make('time','',dateLabel(event.createdAt)));
      if (event.url && /^https:\/\/(www\.)?(youtube\.com|instagram\.com)\//.test(event.url)) {
        const link=make('a','','View post');link.href=event.url;link.target='_blank';link.rel='noopener noreferrer';entry.append(link);
      }
      activity.append(entry);
    }
    if (channel.videos.length) channel.videos.forEach(video => {
      video.creatorChannelId = channel.id;
      const row = renderUpload(video);
      for (const post of (channel.autoPosts || []).filter(post => post.automationKey?.startsWith(`${video.generationJob?.id}:`))) {
        const posting = make('div', 'creator-auto-post');
        posting.append(make('span', '', `${post.platform === 'YOUTUBE' ? 'YouTube' : 'Instagram'}, ${post.status.toLowerCase()}, ${dateLabel(post.scheduledFor)}`));
        if (post.errorMessage) posting.append(make('span', 'creator-channel-error', post.errorMessage));
        const link = make('a', '', post.status === 'PUBLISHED' && post.platform === 'YOUTUBE' ? 'View post' : 'Manage post');
        link.href = post.platformPostUrl && /^https:\/\/(www\.)?(youtube\.com|instagram\.com)\//.test(post.platformPostUrl) ? post.platformPostUrl : post.status === 'PUBLISHED' && post.platform === 'YOUTUBE' && /^[\w-]{11}$/.test(post.platformPostId || '') ? `https://www.youtube.com/watch?v=${post.platformPostId}` : '/publish.html';
        if (post.platformPostUrl) link.textContent = 'View post';
        posting.append(link); row.append(posting);
      }
      activity.append(row);
    });
    else if (!channel.activity?.length) activity.append(make("div", "creator-empty", 'No activity yet. Start monitoring to see clips here.'));
    card.append(activity);
    return card;
  };
  const draw = () => {
    count.textContent = `${channels.length} / 20`;
    list.replaceChildren();
    const focusedCreator = picker.contains(document.activeElement) ? document.activeElement.dataset.creatorId : null;
    picker.replaceChildren();
    picker.hidden = channels.length < 2;
    pagination.hidden = picker.hidden;
    if (!channels.length) {
      const empty = make("div", "creator-empty");
      const add = make("button", "creator-action", "Add a channel");
      add.type = "button";
      add.disabled = !setupReady;
      add.onclick = () => input.focus();
      empty.append(make("strong", "", "No creators monitored yet"), make("span", "", "Add a YouTube channel to see new uploads and generated clips here."), add);
      list.append(empty);
      return;
    }
    page = Math.min(page, Math.max(0, channels.length - 1));
    if (!picker.hidden) {
      channels.forEach((channel, index) => {
        const button = make("button", "creator-pick", channel.title || "YouTube channel");
        button.type = "button";
        button.dataset.creatorId = channel.id;
        if (index === page) button.setAttribute("aria-current", "true");
        button.onclick = () => selectCreator(index);
        picker.append(button);
        if (channel.id === focusedCreator) button.focus({ preventScroll: true });
      });
    }
    previous.disabled = page === 0;
    next.disabled = page >= channels.length - 1;
    pageLabel.textContent = `${page + 1} / ${channels.length}`;
    list.append(renderChannel(channels[page]));
  };
  function selectCreator(index) {
    page = Math.max(0, Math.min(index, channels.length - 1));
    draw();
    list.scrollTop = 0;
    picker.children[page]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  const load = async () => {
    list.setAttribute("aria-busy", "true");
    try {
      const data = await request("/api/creators");
      const connected = await request('/api/accounts').catch(() => ({ accounts: [] }));
      accounts = connected.accounts || [];
      channels = data.channels || [];
      const issues = data.setupIssues || [];
      setupReady = issues.length === 0;
      setup.hidden = setupReady;
      setup.textContent = issues.join(" ");
      submit.disabled = !setupReady;
      draw();
      if (!status.classList.contains("is-error")) status.textContent = "";
    } catch (error) {
      picker.hidden = true;
      pagination.hidden = true;
      const failed = make("div", "creator-empty");
      const retry = make("button", "creator-action", "Try again");
      retry.type = "button";
      retry.onclick = () => {
        retry.disabled = true;
        load();
      };
      failed.append(make("strong", "", "Couldn’t load creators"), make("span", "", error.message), retry);
      list.replaceChildren(failed);
    } finally { list.removeAttribute("aria-busy"); }
  };
  const showError = message => { status.textContent = message; status.classList.add("is-error"); };
  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    status.classList.remove("is-error");
    status.textContent = "Resolving the YouTube channel and enabling upload notifications…";
    try {
      const data = await request("/api/creators", { method: "POST", body: JSON.stringify({ url: input.value, liveClippingEnabled: document.getElementById("creatorLiveEnabled").checked }) });
      input.value = "";
      status.textContent = data.message || "Creator added.";
      await load();
    } catch (error) {
      showError(error.message);
      if (error.channelId) await load();
    } finally { submit.disabled = !setupReady; }
  });
  list.addEventListener('submit', async event => {
    const testForm = event.target.closest('form[data-test-channel]');
    if (testForm) {
      event.preventDefault(); const button=testForm.querySelector('button'); button.disabled=true;
      try { const data=await request(`/api/creators/${encodeURIComponent(testForm.dataset.testChannel)}/test`,{method:'POST',body:JSON.stringify({url:testForm.elements.url.value})}); status.textContent=data.message; await load(); }
      catch(error){showError(error.message);button.disabled=false;} return;
    }
    const autoForm = event.target.closest('form[data-auto-channel]');
    if (!autoForm) return;
    event.preventDefault();
    const save = autoForm.querySelector('button[type=submit]'); save.disabled = true;
    try {
      await request(`/api/creators/${encodeURIComponent(autoForm.dataset.autoChannel)}/auto-post`, { method: 'PATCH', body: JSON.stringify({
        enabled: autoForm.elements.enabled.checked,
        accountIds: [...autoForm.querySelectorAll('input[name=account]:checked')].map(input => input.value),
        visibility: autoForm.elements.visibility.value, intervalMinutes: Number(autoForm.elements.intervalMinutes.value),
      }) });
      status.classList.remove('is-error'); status.textContent = 'Automatic posting settings saved.';
      await load();
    } catch (error) { showError(error.message); save.disabled = false; }
  });
  list.addEventListener("click", async event => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const { action, channelId, active, videoId } = button.dataset;
    button.disabled = true;
    status.classList.remove("is-error");
    try {
      if (action === "toggle") await request(`/api/creators/${encodeURIComponent(channelId)}`, { method: "PATCH", body: JSON.stringify({ active: active !== "true" }) });
      if (action === "toggle-live") await request(`/api/creators/${encodeURIComponent(channelId)}/live`, { method: "PATCH", body: JSON.stringify({ enabled: active !== "true" }) });
      if (action === 'check-live') await request(`/api/creators/${encodeURIComponent(channelId)}/check-live`, { method:'POST',body:'{}' });
      if (action === "retry-connection") await request(`/api/creators/${encodeURIComponent(channelId)}/retry-connection`, { method: "POST", body: "{}" });
      if (action === "remove") {
        if (!window.confirm("Remove this creator and stop monitoring new uploads?")) { button.disabled = false; return; }
        await request(`/api/creators/${encodeURIComponent(channelId)}`, { method: "DELETE" });
      }
      if (action === "retry-video") await request(`/api/creators/${encodeURIComponent(channelId)}/videos/${encodeURIComponent(videoId)}/retry`, { method: "POST", body: "{}" });
      status.textContent = action === "retry-connection" ? "Reconnection requested." : action === "retry-video" ? "Clip generation queued again." : "Creator monitor updated.";
      await load();
    } catch (error) { showError(error.message); button.disabled = false; }
  });
  load();
  window.setInterval(() => { if (!list.querySelector('details[open]')) load(); }, 30000);
})();
