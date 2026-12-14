/**
 * Web Push (browser notifications) for the cleaner web app (PWA).
 *   VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY   generate once: npx web-push generate-vapid-keys
 *   VAPID_SUBJECT                          mailto:you@example.com (or the site URL)
 *
 * A browser subscription is stored in CleanerDeviceToken like a phone token:
 * platform "web", token = the subscription as a JSON string. That keeps one
 * table and one prune path; isWebToken() tells the two kinds apart.
 */
const enabled = () => !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
const publicKey = () => process.env.VAPID_PUBLIC_KEY || null;

/** Is this stored token a browser push subscription (JSON) rather than an FCM token? */
function parseSubscription(token) {
  if (typeof token !== 'string' || token[0] !== '{') return null;
  try {
    const sub = JSON.parse(token);
    if (sub && typeof sub.endpoint === 'string' && sub.keys && sub.keys.p256dh && sub.keys.auth) return sub;
  } catch { /* not JSON */ }
  return null;
}
const isWebToken = (token) => parseSubscription(token) !== null;

// web-push is ESM-only from v4, so it is loaded with import() on first use.
let libPromise;
const loadLib = () => (libPromise ||= import('web-push').then((m) => {
  const lib = m.default || m;
  lib.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:info@todscleaning.nl', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
  return lib;
}).catch((e) => { libPromise = undefined; throw e; }));

/**
 * tokens: stored subscription strings. Returns { successCount, failureCount, invalidTokens }
 * where invalidTokens are subscriptions the push service says are gone (404/410).
 */
async function send(tokens, { title, body, data }) {
  const result = { successCount: 0, failureCount: 0, invalidTokens: [] };
  if (!enabled() || tokens.length === 0) return result;
  const lib = await loadLib();
  const payload = JSON.stringify({ title, body, data: data || {} });
  await Promise.all(tokens.map(async (token) => {
    const sub = parseSubscription(token);
    if (!sub) return;
    try {
      await lib.sendNotification(sub, payload, { TTL: 60 * 60 * 12, urgency: 'high' });
      result.successCount += 1;
    } catch (e) {
      result.failureCount += 1;
      if (e && (e.statusCode === 404 || e.statusCode === 410)) result.invalidTokens.push(token);
    }
  }));
  return result;
}

/** Test hook: use a fake web-push library. */
const _setLibForTests = (lib) => { libPromise = lib ? Promise.resolve(lib) : undefined; };

module.exports = { enabled, publicKey, isWebToken, parseSubscription, send, _setLibForTests };
