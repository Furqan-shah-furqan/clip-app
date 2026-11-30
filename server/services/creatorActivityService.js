const prisma = require('../lib/prisma');
async function recordActivity(channelId, key, stage, message, url = null) {
  if (!channelId) return;
  await prisma.creatorActivity.upsert({ where: { key }, update: { message: String(message).slice(0, 500), url },
    create: { key, creatorChannelId: channelId, stage, message: String(message).slice(0, 500), url } });
}
module.exports = { recordActivity };
