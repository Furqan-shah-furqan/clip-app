# Automatic creator clipping — Part 1

Part 1 monitors a YouTube channel for published video uploads. A YouTube push notification creates a ClipFlow generation job for that user's account; the existing generation worker then makes up to three vertical clips. The monitor skips the channel's existing uploads, filters YouTube title/description update events by upload date and video ID, and leaves upcoming or active broadcasts for Part 2. It does not publish to social accounts; that belongs to Part 3.

## Setup

The backend needs:

- `CUSTOMER_AUTH_ENABLED=true` so monitored channels and generated jobs are tied to a signed-in ClipFlow account.
- `YOUTUBE_API_KEY` with YouTube Data API v3 enabled. ClipFlow already uses this variable for YouTube video information; Creator Monitor also uses it to resolve channel links and seed the current upload list.
- `APP_URL` set to the public HTTPS URL of this service if `RENDER_EXTERNAL_URL` is not present. The public YouTube webhook callback must be reachable at `/webhooks/youtube/:channelId`.
- The existing PostgreSQL, Redis, and generation worker configuration.

The Render Docker entrypoint runs `prisma db push` at startup, so it creates the two Part 1 tables on the next deploy. The service requests five-day YouTube feed subscriptions and renews them before they expire.

## Use

Sign in, open the left workspace menu, and select **Creator monitor** (or visit `/creators.html`). Paste a YouTube channel link, `@handle`, legacy `/user/` link, or public video link. ClipFlow resolves the channel, marks its current uploads as existing, and asks Google's PubSubHubbub hub to send future Atom feed notifications. The channel card shows the subscription state, detected uploads, and generation status; failed queue attempts can be retried there.

The YouTube push feed reports uploads and title/description edits. ClipFlow records each channel/video pair once and only queues items published after monitoring began. The notification endpoint also validates the hub's HMAC signature before processing a feed.

## Detection and recovery

- Signed push notifications are the primary trigger. A fallback check of each active creator's uploads playlist runs 20 seconds after startup and every five minutes while the service is running. Old videos and ongoing/upcoming live streams are excluded.
- The generation job and its link to the detected upload are committed in one database transaction. Duplicate notifications, playlist checks, and concurrent retries reuse that link.
- When Redis delivery fails, the upload stays in `QUEUEING`. A later notification or fallback check retries the same job with its deterministic BullMQ ID. Failed generation jobs can be retried from Creator Monitor.
- Automatic jobs request up to three clips; short sources can produce fewer. The source duration is passed to generation so transcript failures can use the existing time-based fallback. These fallback moments are not guaranteed to be highlights.
- If the trim provider is unavailable, generation tries the existing full-source downloader once per job. If every downloader is blocked, Creator Monitor shows **Source upload needed**, rather than claiming clips are ready.

The service and generation worker must remain available for continuous automation. In-process fallback checks do not run while a Render service is asleep or suspended. Use a service that stays running when continuous monitoring is required.

## Validation

Run `node --test tests/creator-monitor.test.js tests/youtube-quota.test.js` for notification signatures, duplicate protection, upload filtering, queue recovery, missed-upload detection, and downloader fallback coverage. A real end-to-end check should deliver a signed feed notification, observe one owned generation job consume Redis, and verify a playable output. Replaying an older public upload with an isolated test monitor verifies the pipeline, but does not verify receipt of a future Google-delivered notification; verify that separately when a monitored creator publishes.

Verified locally on November 29, 2026:

- Build passed. Full suite: main 96/101 passing; this branch 104/109 passing. All eight added tests passed. The same five failures occur on main: the hero VM lacks `window`, its asset-version assertion is stale, the caption export fixture does not escape Windows FFmpeg paths, the public-page test cannot find its expected handler, and the fallback-source test expects POSIX path separators on Windows. These unrelated failures were left unchanged.
- Two concurrent signed notifications for an isolated monitor produced one database job. The real Redis worker downloaded public video `jNQXAC9IVRw`, rendered a 17-second vertical clip and reached `COMPLETED`. This was an older-video replay with a synthetic monitoring cutoff, not a new creator publication.
- Headless Chromium loaded the actual returned clip through Creator Monitor, reached playable video state, and advanced playback. A separate browser response fixture confirmed that blocked downloads show **Source upload needed** and the upload guidance.
- The local Supabase session pool hit its connection cap; the test was rerun successfully through its transaction pool with a two-connection local limit. No database credentials or `.env.local` changes are committed.

Still requires a natural production event: receipt of a Google-delivered notification when a monitored creator publishes a new video. Live-stream processing and automatic social publishing remain outside Part 1.
