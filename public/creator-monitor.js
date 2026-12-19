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
  const setupDialog = document.getElementById("creatorSetupDialog");
  const setupForm = document.getElementById("creatorSetupForm");
  const setupPresets = document.getElementById("creatorSetupPresets");
  const presetTrack = document.getElementById("creatorPresetTrack");
  const presetsPrevious = document.getElementById("creatorPresetsPrevious");
  const presetsNext = document.getElementById("creatorPresetsNext");
  const setupFacecam = document.getElementById("creatorSetupFacecam");
  const setupTitle = document.getElementById("creatorSetupTitle");
  const setupStep = document.getElementById("creatorSetupStep");
  const setupError = document.getElementById("creatorSetupError");
  const setupNext = document.getElementById("creatorSetupNext");
  const setupBack = document.getElementById("creatorSetupBack");
  const setupCancel = document.getElementById("creatorSetupCancel");
  const notifications = document.getElementById("creatorNotifications");
  const notificationsFeed = document.getElementById("creatorNotificationsFeed");
  const notificationsToggle = document.getElementById("creatorNotificationsToggle");
  const notificationCount = document.getElementById("creatorNotificationCount");
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  let channels = [];
  let accounts = [];
  let page = 0;
  let captionJobsPending = 0;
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
  const captionOptions = [["random", "Random preset per clip"], ...window.CAPTION_PRESETS.map(preset => [preset.id, preset.name])];
  for (const [id, name] of captionOptions) {
    const label = make("label", "creator-setup-preset");
    const option = make("input");
    option.type = "radio";
    option.name = "captionPreset";
    option.value = id;
    option.defaultChecked = id === "random";
    const preset = window.getPresetById(id);
    const preview = make("span", "creator-preset-preview");
    preview.setAttribute("aria-hidden", "true");
    const sample = make("span", "creator-preset-sample");
    if (preset) {
      const style = preset.style;
      sample.style.setProperty("--sample-font", style.fontFamily);
      sample.style.setProperty("--sample-weight", style.fontWeight);
      sample.style.setProperty("--sample-case", style.textTransform);
      sample.style.setProperty("--sample-accent", style.highlightColor);
      sample.style.setProperty("--sample-hero-font", style.heroFontFamily);
      sample.append(document.createTextNode("Make "), make("strong", "", "it"), document.createTextNode(" count"));
    } else {
      sample.append(document.createTextNode("Mix it "), make("strong", "", "up"));
    }
    preview.append(sample);
    label.append(option, preview, make("span", "creator-preset-name", name));
    presetTrack.append(label);
  }
  const syncPresetArrows = () => {
    const limit = presetTrack.scrollWidth - presetTrack.clientWidth;
    presetsPrevious.hidden = limit <= 8 || presetTrack.scrollLeft < 2;
    presetsNext.hidden = limit <= 8 || presetTrack.scrollLeft >= limit - 2;
  };
  const scrollPresets = direction => {
    const behavior = matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    presetTrack.scrollBy({ left: direction * (presetTrack.firstElementChild.offsetWidth + 10), behavior });
  };
  presetsPrevious.addEventListener("click", () => scrollPresets(-1));
  presetsNext.addEventListener("click", () => scrollPresets(1));
  presetTrack.addEventListener("scroll", syncPresetArrows, { passive: true });
  new ResizeObserver(syncPresetArrows).observe(presetTrack);
  presetTrack.addEventListener("focusin", event => {
    event.target.closest("label")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  let notificationsRequest;
  const loadNotifications = async () => {
    if (notificationsRequest) return notificationsRequest;
    notificationsRequest = refreshNotifications();
    try { await notificationsRequest; }
    finally { notificationsRequest = null; }
  };
  async function refreshNotifications() {
    try {
      const data = await request(`/api/creators/notifications?timeZone=${encodeURIComponent(timeZone)}`);
      const feed = make("ul", "creator-activity-list");
      const notices = data.notifications || [];
      notificationCount.hidden = notices.length === 0;
      notificationCount.textContent = String(notices.length);
      notificationsToggle.setAttribute("aria-label", notices.length ? `Open notifications (${notices.length})` : "Open notifications");
      for (const notice of notices) {
        const date = new Date(`${notice.day}T12:00:00Z`);
        const when = notice.today ? "today" : `on ${date.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" })}`;
        const platform = notice.platform === "INSTAGRAM" ? "Instagram" : "YouTube";
        const noun = notice.count === 1 ? "clip" : "clips";
        feed.append(make("li", "creator-activity-event", `${notice.count} ${noun} posted to ${platform} ${when}`));
      }
      notificationsFeed.replaceChildren(notices.length ? feed : make("p", "", "No clips posted in the last 7 days."));
    } catch (error) {
      notificationsFeed.textContent = error.message;
    }
  }
  notificationsToggle.addEventListener("click", () => {
    notificationsToggle.setAttribute("aria-expanded", "true");
    notificationsFeed.textContent = "Loading notifications…";
    notifications.showModal();
    loadNotifications();
  });
  document.getElementById("creatorNotificationsClose").addEventListener("click", () => notifications.close());
  notifications.addEventListener("close", () => notificationsToggle.setAttribute("aria-expanded", "false"));
  notifications.addEventListener("click", event => {
    if (event.target !== notifications) return;
    const rect = notifications.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) notifications.close();
  });
  const postingTimes = Array.from({ length: 96 }, (_, index) => {
    const time = `${String(Math.floor(index / 4)).padStart(2, "0")}:${String(index % 4 * 15).padStart(2, "0")}`;
    return [time, time];
  });
  const selectField = (name, caption, options, value) => {
    const label = make("label", "", caption);
    const select = make("select");
    select.name = name;
    for (const [id, text] of options) {
      const option = make("option", "", text);
      option.value = String(id);
      select.append(option);
    }
    select.value = String(value);
    label.append(select);
    return label;
  };
  const jobLabel = video => {
    const state = video.generationJob?.status || video.status;
    if (video.generationJob?.clips?.length && ["FAILED", "CANCELLED"].includes(state)) return "Clips available · Batch incomplete";
    if (video.generationJob?.accessBlocked) return video.isLiveCapture ? "Capture blocked" : "Source unavailable";
    if (video.isLiveCapture && !["COMPLETED", "FAILED", "CANCELLED"].includes(state)) {
      if (video.generationJob?.stage?.startsWith("Recording a ")) return "Recording live section";
      if (video.generationJob?.stage?.startsWith("Connecting to the creator")) return "Connecting to live";
    }
    return ({ QUEUED: "Queued", QUEUEING: "Waiting for queue", TRANSCRIBING: "Finding moments", ANALYZING: "Finding moments", SELECTING_MOMENTS: "Selecting clips", DOWNLOADING: "Downloading", RENDERING: "Rendering clips", FINALIZING: "Finishing clips", AWAITING_UPLOAD: "Source upload needed", COMPLETED: "Clips ready", FAILED: "Generation failed", CANCELLED: "Cancelled" })[state] || "Queued";
  };
  const liveIndicator = channel => {
    if (!channel.active) return ["paused", "Monitoring paused"];
    if (!channel.liveClippingEnabled) return ["off", "Live clipping off"];
    if (channel.liveStatus !== "LIVE") {
      return ["waiting", ({ UPCOMING: "Waiting for stream to start", ENDED: "Stream ended", ERROR: "Live check needs attention" })[channel.liveStatus] || "Watching for live streams"];
    }
    const capture = channel.videos.find(video => video.isLiveCapture && video.videoId === channel.liveVideoId);
    if (!capture) return ["live", "Live detected"];
    if (capture.generationJob?.accessBlocked) return ["blocked", "Live detected · Capture blocked"];
    if (capture.generationJob?.status === "FAILED" && !capture.generationJob.clips?.length) return ["blocked", "Live detected · Capture failed"];
    const label = jobLabel(capture);
    return ["live", `Live detected · ${label === "Queued" ? "Capture queued" : label}`];
  };
  const renderUpload = video => {
    const row = make("li", "creator-activity-event creator-upload");
    const left = make("div", "creator-upload-copy");
    const link = make("a", "creator-upload-title", video.title || "New upload");
    link.href = escapeUrl(video.videoUrl);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    left.append(link, make("p", "creator-upload-meta", `${video.isLiveCapture ? "Live section" : "Uploaded"} ${dateLabel(video.publishedAt)}`));
    const right = make("div", "creator-upload-actions");
    const state = video.generationJob?.status || video.status;
    const clips = video.generationJob?.clips || [];
    const stateLabel = make("span", "creator-upload-status", jobLabel(video));
    stateLabel.dataset.status = state;
    right.append(stateLabel);
    if (state === "FAILED" && !video.generationJob?.accessBlocked && !video.isLiveCapture) {
      const retry = make("button", "creator-action", "Retry clips");
      retry.type = "button";
      retry.dataset.action = "retry-video";
      retry.dataset.channelId = video.creatorChannelId;
      retry.dataset.videoId = video.id;
      right.append(retry);
    }
    left.append(right);
    row.append(left);
    let message = video.generationJob?.errorMessage || video.errorMessage || (state === "AWAITING_UPLOAD" ? video.generationJob?.stage : "");
    if (video.generationJob?.accessBlocked) {
      message = /LIVE_SOURCE_RESTRICTED/.test(message) ? "YouTube requires access to this private or members-only video."
        : "YouTube blocked the live feed from this server. ClipFlow can try the replay when it becomes available.";
    }
    if (message) left.append(make("p", "creator-upload-error", message));
    if (clips.length) {
      row.classList.add("creator-upload-with-clips");
      const captions = make("form", "creator-caption-form");
      captions.dataset.captionChannel = video.creatorChannelId;
      captions.dataset.captionVideo = video.id;
      const apply = make("button", "creator-action", "Apply to all clips");
      apply.type = "submit";
      const preset = selectField("preset", "Caption preset", captionOptions, video.generationJob.captionPreset || "random");
      const select = preset.querySelector("select");
      select.setAttribute("aria-label", "Caption preset");
      apply.disabled = select.disabled = !["COMPLETED", "FAILED", "CANCELLED"].includes(state);
      captions.append(preset, apply);
      left.append(captions);
      if (clips.some(clip => clip.captionError) || (!apply.disabled && clips.some(clip => !clip.captionPreset))) {
        left.append(make("p", "creator-upload-error", "Some clips still need captions."));
      }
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
        card.append(player);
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
    const [liveState, liveText] = liveIndicator(channel);
    const liveBadge = make("span", "creator-live-badge", liveText);
    liveBadge.dataset.state = liveState;
    liveBadge.title = channel.liveTitle || "";
    liveControls.append(liveBadge, liveToggle);
    const check = make('button', 'creator-action', 'Check live now'); check.type = 'button'; check.dataset.action = 'check-live'; check.dataset.channelId = channel.id;
    check.disabled = !channel.active || !channel.liveClippingEnabled; liveControls.append(check);
    if (channel.lastLiveCheckAt) liveControls.append(make('span','creator-upload-meta', `Last check: ${dateLabel(channel.lastLiveCheckAt)}`));
    card.append(liveControls);
    if (channel.liveError && channel.liveClippingEnabled) card.append(make("p", "creator-channel-error", channel.liveError));
    const automation = make('details', 'creator-auto-settings');
    automation.append(make('summary', '', channel.autoPostEnabled ? 'Captions & auto-posting (on)' : 'Captions & auto-posting (off)'));
    const autoForm = make('form', 'creator-auto-form');
    autoForm.dataset.autoChannel = channel.id;
    const enableLabel = make('label', 'creator-auto-check');
    const enable = make('input'); enable.type = 'checkbox'; enable.name = 'enabled'; enable.checked = Boolean(channel.autoPostEnabled);
    enableLabel.append(enable, document.createTextNode('Automatically post future clips'));
    autoForm.append(enableLabel);
    const settings = channel.autoPostSettings || {};
    const facecamLabel = make('label', 'creator-auto-check');
    const facecam = make('input'); facecam.type = 'checkbox'; facecam.name = 'autoFacecam'; facecam.checked = settings.autoFacecam === true;
    facecamLabel.append(facecam, document.createTextNode('Auto-detect facecam for new clips'));
    autoForm.append(facecamLabel);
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
    const timeZone = settings.postingWindow?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    autoForm.dataset.timeZone = timeZone;
    for (const [name, caption, options, value] of [
      ['visibility', 'YouTube visibility', [['private', 'Private'], ['unlisted', 'Unlisted'], ['public', 'Public']], settings.visibility || 'private'],
      ['intervalMinutes', 'Time between posts', [[15, '15 minutes'], [30, '30 minutes'], [60, '1 hour'], [180, '3 hours'], [360, '6 hours'], [1440, '1 day']], settings.intervalMinutes || 60],
      ['captionPreset', 'Caption preset for new uploads', captionOptions, settings.captionPreset || 'random'],
      ['postingStart', `Posting window start (${timeZone})`, postingTimes, settings.postingWindow?.start || '18:00'],
    ]) {
      fields.append(selectField(name, caption, options, value));
    }
    autoForm.append(fields, make('p', 'creator-upload-meta', 'Choose a three-hour window when your audience is active. Settings apply to future clips. Instagram posts are public. Changing posting settings cancels waiting posts.'));
    const autoActions = make('div', 'creator-auto-actions');
    const save = make('button', 'creator-action', 'Save settings'); save.type = 'submit';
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
    const activity = make("section", "creator-upload-list");
    activity.append(make("h3", "creator-upload-heading", "Activity"));
    const eventList = make("ul", "creator-activity-list");
    const events = [];
    const displayedPostIds = new Set();
    const seenCaptures = new Set();
    for (const video of channel.videos) {
      const duplicateFailure = video.isLiveCapture && video.generationJob?.status === "FAILED" && seenCaptures.has(video.videoId);
      if (duplicateFailure) continue;
      if (video.isLiveCapture) seenCaptures.add(video.videoId);
      video.creatorChannelId = channel.id;
      const row = renderUpload(video);
      const posts = (channel.autoPosts || []).filter(post => post.automationKey?.startsWith(`${video.generationJob?.id}:`));
      for (const post of posts) {
        displayedPostIds.add(post.id);
        const posting = make('div', 'creator-auto-post');
        posting.append(make('span', '', `${post.platform === 'YOUTUBE' ? 'YouTube' : 'Instagram'}, ${post.status.toLowerCase()}, ${dateLabel(post.scheduledFor)}`));
        if (post.errorMessage) posting.append(make('span', 'creator-upload-error', post.errorMessage));
        const link = make('a', '', 'Manage post');
        link.href = '/publish.html';
        if (/^https:\/\/(www\.)?(youtube\.com|instagram\.com)\//.test(post.platformPostUrl || '')) {
          link.href = post.platformPostUrl;
          link.textContent = 'View post';
        } else if (post.status === 'PUBLISHED' && post.platform === 'YOUTUBE' && /^[\w-]{11}$/.test(post.platformPostId || '')) {
          link.href = `https://www.youtube.com/watch?v=${post.platformPostId}`;
          link.textContent = 'View post';
        }
        posting.append(link); row.append(posting);
      }
      events.push({ row, date: video.createdAt || video.publishedAt });
    }
    for (const event of channel.activity || []) {
      const publishingEvent = ["Queued", "Posted"].includes(event.stage) || event.message?.endsWith("Reconnect this account or retry from Publishing.");
      if (!publishingEvent || displayedPostIds.has(event.key?.split(":")[0])) continue;
      const entry = make('li','creator-activity-event');
      entry.append(make('strong','',event.stage),make('span','',event.message),make('time','',dateLabel(event.createdAt)));
      if (event.url && /^https:\/\/(www\.)?(youtube\.com|instagram\.com)\//.test(event.url)) {
        const link=make('a','','View post');link.href=event.url;link.target='_blank';link.rel='noopener noreferrer';entry.append(link);
      }
      events.push({ row: entry, date: event.createdAt });
    }
    events.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
    for (const event of events) eventList.append(event.row);
    activity.append(events.length ? eventList : make("p", "creator-upload-meta", "New uploads and live captures will appear here."));
    card.append(activity);
    return card;
  };
  const draw = () => {
    count.textContent = `${channels.length} / 20`;
    list.replaceChildren();
    const focusedCreator = picker.contains(document.activeElement) ? document.activeElement.dataset.creatorId : null;
    picker.replaceChildren();
    picker.hidden = channels.length === 0;
    pagination.hidden = channels.length < 2;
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
        const name = channel.title || "YouTube channel";
        const button = make("button", "creator-pick");
        const [liveState, liveText] = liveIndicator(channel);
        const isLive = liveState === "live" || liveState === "blocked";
        button.setAttribute("aria-label", name);
        button.title = isLive ? `${name} · ${liveText}` : name;
        if (isLive) button.dataset.live = liveState;
        button.append(make("span", "creator-pick-fallback", name.trim().slice(0, 1).toUpperCase()));
        if (channel.thumbnailUrl) {
          const photo = make("img", "creator-pick-photo");
          photo.alt = "";
          photo.src = safeImageUrl(channel.thumbnailUrl);
          photo.addEventListener("error", () => photo.remove(), { once: true });
          button.append(photo);
        }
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
  const showSetupStep = facecam => {
    setupDialog.dataset.step = facecam ? "facecam" : "captions";
    setupPresets.hidden = facecam;
    setupFacecam.hidden = !facecam;
    setupStep.textContent = facecam ? "Step 3 of 3" : "Step 2 of 3";
    setupTitle.textContent = facecam ? "Set up facecam" : "Choose a caption style";
    setupNext.textContent = facecam ? "Start monitoring" : "Continue";
    setupError.hidden = true;
    if (setupDialog.open) setupTitle.focus();
  };
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (submit.disabled) return;
    setupForm.reset();
    presetTrack.scrollLeft = 0;
    showSetupStep(false);
    setupDialog.showModal();
    setupTitle.focus();
  });
  setupCancel.addEventListener("click", () => setupDialog.close());
  setupBack.addEventListener("click", () => {
    if (!setupFacecam.hidden) showSetupStep(false);
    else { setupDialog.close(); input.focus(); }
  });
  setupDialog.addEventListener("cancel", event => {
    if (setupNext.disabled) event.preventDefault();
  });
  setupForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (setupNext.disabled) return;
    if (setupFacecam.hidden) return showSetupStep(true);
    setupNext.disabled = setupBack.disabled = setupCancel.disabled = true;
    setupNext.textContent = "Starting…";
    setupError.hidden = true;
    try {
      const data = await request("/api/creators", { method: "POST", body: JSON.stringify({
        url: input.value, liveClippingEnabled: document.getElementById("creatorLiveEnabled").checked,
        captionPreset: setupForm.elements.captionPreset.value, autoFacecam: setupForm.elements.autoFacecam.checked,
      }) });
      input.value = "";
      setupDialog.close();
      page = 0;
      status.classList.remove("is-error");
      await load();
      status.textContent = data.message || "Creator added.";
    } catch (error) {
      if (error.channelId) {
        setupDialog.close();
        input.value = "";
        showError(error.message);
        await load();
      } else {
        setupError.textContent = error.message;
        setupError.hidden = false;
      }
    } finally {
      setupNext.disabled = setupBack.disabled = setupCancel.disabled = false;
      setupNext.textContent = "Start monitoring";
    }
  });
  list.addEventListener('submit', async event => {
    const captionForm = event.target.closest('form[data-caption-video]');
    if (captionForm) {
      event.preventDefault();
      const button = captionForm.querySelector('button[type=submit]');
      if (button.disabled) return;
      button.disabled = true;
      button.textContent = 'Rendering captions…';
      captionJobsPending++;
      const base = `/api/creators/${encodeURIComponent(captionForm.dataset.captionChannel)}`;
      try {
        const job = await request(`${base}/videos/${encodeURIComponent(captionForm.dataset.captionVideo)}/captions`, {
          method: 'POST', body: JSON.stringify({ preset: captionForm.elements.preset.value }),
        });
        let result;
        do {
          await new Promise(resolve => setTimeout(resolve, 3000));
          result = await request(`${base}/caption-jobs/${encodeURIComponent(job.id)}`);
          if (result.status === 'failed') throw new Error(result.error);
        } while (result.status !== 'completed');
        await load();
        if (result.failed) {
          showError(`Captioned ${result.captioned} of ${result.captioned + result.failed} clips. Check that the remaining clips have speech, then retry.`);
        } else {
          status.classList.remove('is-error');
          status.textContent = 'Caption preset applied.';
        }
      } catch (error) {
        showError(error.message);
      } finally {
        captionJobsPending--;
        button.disabled = false;
        button.textContent = 'Apply to all clips';
      }
      return;
    }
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
        captionPreset: autoForm.elements.captionPreset.value,
        autoFacecam: autoForm.elements.autoFacecam.checked,
        postingWindow: { start: autoForm.elements.postingStart.value, timeZone: autoForm.dataset.timeZone },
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
  loadNotifications();
  window.setInterval(() => {
    if (!document.hidden) loadNotifications();
    if (!captionJobsPending && !list.querySelector('details[open], .cf-select-trigger[aria-expanded=true]') && !list.contains(document.activeElement)) load();
  }, 30000);
})();
