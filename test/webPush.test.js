const webpush = require('../src/lib/providers/webpush');
const { _sendPushNow } = require('../src/lib/notificationClient');

const sub = (id) => JSON.stringify({ endpoint: `https://push.example/${id}`, keys: { p256dh: 'p', auth: 'a' } });

describe('web push provider', () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; webpush._setLibForTests(null); });

  test('tells browser subscriptions from FCM tokens', () => {
    expect(webpush.isWebToken(sub('1'))).toBe(true);
    expect(webpush.isWebToken('fcm:APA91bH...')).toBe(false);
    expect(webpush.isWebToken('{"endpoint":"x"}')).toBe(false); // no keys
    expect(webpush.isWebToken('{not json')).toBe(false);
    expect(webpush.isWebToken(undefined)).toBe(false);
  });

  test('is off without VAPID keys and sends nothing', async () => {
    delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY;
    expect(webpush.enabled()).toBe(false);
    expect(await webpush.send([sub('1')], { title: 't', body: 'b' })).toEqual({ successCount: 0, failureCount: 0, invalidTokens: [] });
  });

  test('counts successes, prunes gone subscriptions (404/410), keeps others', async () => {
    process.env.VAPID_PUBLIC_KEY = 'pub'; process.env.VAPID_PRIVATE_KEY = 'priv';
    const gone = sub('gone'); const flaky = sub('flaky');
    const sent = [];
    webpush._setLibForTests({
      sendNotification: async (s, payload) => {
        sent.push({ endpoint: s.endpoint, payload: JSON.parse(payload) });
        if (s.endpoint.endsWith('gone')) throw Object.assign(new Error('gone'), { statusCode: 410 });
        if (s.endpoint.endsWith('flaky')) throw Object.assign(new Error('boom'), { statusCode: 500 });
      },
    });
    const res = await webpush.send([sub('ok'), gone, flaky], { title: 'New job', body: 'Tomorrow', data: { bookingId: 'b1' } });
    expect(res).toEqual({ successCount: 1, failureCount: 2, invalidTokens: [gone] });
    expect(sent[0].payload).toEqual({ title: 'New job', body: 'Tomorrow', data: { bookingId: 'b1' } });
  });

  test('sendPush routes browser subscriptions to web push and returns their dead ones', async () => {
    process.env.VAPID_PUBLIC_KEY = 'pub'; process.env.VAPID_PRIVATE_KEY = 'priv';
    const gone = sub('gone');
    webpush._setLibForTests({ sendNotification: async (s) => { if (s.endpoint.endsWith('gone')) throw Object.assign(new Error('x'), { statusCode: 404 }); } });
    const res = await _sendPushNow({ tokens: [sub('ok'), gone, 'some-fcm-token'], title: 't', body: 'b' });
    expect(res.successCount).toBe(1);
    expect(res.invalidTokens).toEqual([gone]); // the FCM token is untouched (Firebase is not configured in tests)
  });
});
