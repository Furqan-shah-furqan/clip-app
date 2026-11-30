# Automatic creator clipping — Part 2

Part 2 adds optional clipping while a monitored YouTube creator is live. Enable **Also clip while this creator is live** when adding a creator, or switch **Live clips: off** to **Live clips: on** on an existing creator card. Existing monitors default to off, so deploying does not start recording their broadcasts unexpectedly.

## Behavior

- The existing five-minute monitor loop checks enabled creators' public `/live` pages with the installed yt-dlp. Signed YouTube notifications also recognize live and upcoming broadcasts. No recurring `search.list` calls are required.
- Upcoming broadcasts wait. Active broadcasts queue bounded recordings through the existing Redis generation worker. Ended or offline broadcasts stop scheduling recordings.
- Each recording defaults to 120 seconds. `LIVE_CAPTURE_SECONDS` can set 30–300 seconds. Video and separate audio feeds are recorded together; recordings have a hard time limit and are never full-broadcast downloads.
- The worker uses the recorded file in the existing moment-selection and vertical-clip pipeline, with up to three clips per recording. It checks the real recorded duration before generation, including when a broadcast ends early.
- Source captures are separate records from published uploads. One capture per creator can be outstanding at once, and each creator/video/five-minute window is unique. Queue delivery is recoverable without duplicating jobs.
- Creator Monitor displays live status, recording progress, results and errors alongside uploaded-video clips. Pausing the monitor, disabling live clips, removing the creator or deleting its owner prevents further recordings. An active recording checks for cancellation every five seconds while the database is reachable.
- Sampled broadcasts do not trigger a second full-broadcast download when their archive is published.

This is periodic sampling, not continuous recording or chat-spike detection. The worker waits for the current recording and generation job to finish before scheduling another; busy workers can leave gaps. No clips are posted to social accounts. Automatic publishing is Part 3.

## Deployment

The Prisma schema adds opt-in live fields on `CreatorChannel` and a `CreatorLiveCapture` table. The existing Docker entrypoint synchronizes that schema. No new packages or frontend framework are used. The existing YouTube cookies, yt-dlp, FFmpeg, transcription, storage and generation-worker configuration still apply.

The service and worker must stay running. Sleeping or suspended hosting cannot continuously check or sample streams. YouTube can block a provider or hosting IP; the monitor reports errors and tries again on later checks rather than claiming a clip succeeded.

The Docker image pins yt-dlp 2026.11.23 after its cached dependency layers. Live lookup retries a public Android VR client without cookies when a configured browser session is rejected. Owner-visible errors distinguish timeouts, outdated tools, expired authentication and blocked access without exposing provider URLs or credentials.

## Validation

`node --test tests/creator-live.test.js tests/creator-monitor.test.js` covers duplicate checks, bounded real media recording with separate audio/video, cancellation, opt-in and owner checks, upcoming/active/ended transitions, queue recovery, safe errors, and preservation of upload monitoring. Browser smoke checks cover the per-creator live toggle and the new-creator opt-in request.

Verified locally on November 29, 2026:

- The supplied live stream `gnRkHCIZhao` was detected as live. An isolated monitor queued a real Redis generation job, recorded a 30-second section with audio, and completed one 720×1280 vertical clip. The smoke test used `LIVE_CAPTURE_SECONDS=30`, a one-clip job limit, and the existing fast center-crop setting to keep the test bounded; production defaults remain 120 seconds and up to three clips.
- Headless Chromium played that generated clip in Creator Monitor, advancing beyond the first frame. The live-state display, opt-in checkbox request and live toggle were checked separately in the browser.
- Seven new live tests pass. Full suite: 111/116 pass; the same five pre-existing failures documented for Part 1 remain. No unrelated failures were changed.
- The first public-stream test encountered local database connectivity and worker-lease problems. The worker lease is now two minutes, and local-only connection timeouts were increased before the successful supplied-stream test. Cloud upload timed out locally; browser playback used the existing local export fallback. Durable cloud storage and provider access from Render still depend on its environment and network.

No real customer monitors were enabled for live clipping by these tests. Test accounts and their monitor/job rows are removed before deployment.
