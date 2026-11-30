# Creator auto-posting

ClipFlow can send newly generated creator clips to connected YouTube and Instagram accounts. This includes clips from new uploads and optional live recordings.

## Set up

1. Open **Publishing** and connect the destination accounts to your ClipFlow account.
2. Open **Creator Monitor** and expand **Auto-posting: off · Set up** on a creator.
3. Select **Automatically post future clips** and choose the destination accounts.
4. Choose YouTube visibility and the interval between posts, then save.

YouTube defaults to private. Instagram publishing creates public Reels on an eligible professional account. A connected account still needs valid provider permissions and tokens.

Settings apply only to generation jobs created after saving. Existing clips are not posted retroactively. Changing settings cancels waiting posts and applies the new settings to future jobs. Turning auto-posting off cancels waiting posts. An upload already in progress can finish.

## Posting history

Creator activity shows each posting job's destination, scheduled time, status, and error. Use **Accounts & posting history** to manage posts, reconnect accounts, cancel waiting posts, or retry failures.

The interval is shared across automatic clips targeting the same account. It ranges from 15 minutes to one day. YouTube and Instagram enforce their own quotas in addition to this interval.

## Reliability

- A database key prevents the same generation result from creating duplicate posting jobs.
- Completed generation jobs and queued posts are reconciled during creator polling, including after a restart or queue interruption.
- Generated clips need durable Cloudinary storage. YouTube can retrieve that stored video after Render loses its local copy.
- Accepted YouTube video IDs and Instagram container/media IDs are saved for retries.
- An automatic upload interrupted before its provider ID was saved requires review. Check the destination account before retrying, because the upload might have succeeded remotely.
- Disconnected accounts, expired access, provider failures, and unavailable hosting remain visible as errors. They do not turn a successful clipping job into a generation failure.

Render's free service sleeps after 15 minutes without inbound requests. Continuous unattended monitoring and scheduled publishing require an always-running service. This implementation does not change your Render plan.
