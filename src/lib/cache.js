const Redis = require('ioredis');

let client;
function getClient() {
  if (client) return client;
  const url = process.env.REDIS_URL;
  if (!url) return null;
  client = new Redis(url);
  return client;
}

async function get(key) {
  const c = getClient();
  if (!c) return null;
  const v = await c.get(key);
  return v ? JSON.parse(v) : null;
}

async function set(key, value, ttlSeconds = 60) {
  const c = getClient();
  if (!c) return false;
  await c.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  return true;
}

/**
 * Deletes every key that starts with prefix (SCAN, never KEYS, so a big Redis
 * is not blocked). Returns how many were removed; 0 without Redis.
 */
async function delPrefix(prefix) {
  const c = getClient();
  if (!c) return 0;
  let removed = 0;
  const stream = c.scanStream({ match: `${prefix}*`, count: 200 });
  for await (const keys of stream) {
    if (keys.length) removed += await c.del(...keys);
  }
  return removed;
}

module.exports = { get, set, delPrefix, getClient };
