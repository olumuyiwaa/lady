jest.mock('../src/config/logger', () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }));

describe('notification queue fallback', () => {
  afterEach(() => { jest.resetModules(); delete process.env.NOTIFICATION_QUEUE; jest.useRealTimers(); });

  test('sends directly when the queue never answers (Redis unreachable)', async () => {
    process.env.NOTIFICATION_QUEUE = 'true';
    jest.doMock('../src/lib/queue', () => ({ notificationQueue: { add: () => new Promise(() => {}) } }));
    const logger = require('../src/config/logger');
    jest.useFakeTimers();
    const client = require('../src/lib/notificationClient');
    const p = client.sendSms({ to: '+31600000000', body: 'hi' });
    await jest.advanceTimersByTimeAsync(3100);
    await expect(p).resolves.not.toEqual({ queued: true });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('could not queue sms'), expect.anything());
  });

  test('does not load the queue (no Redis connection) when it is switched off', () => {
    const load = jest.fn(() => ({ notificationQueue: {} }));
    jest.doMock('../src/lib/queue', load);
    require('../src/lib/notificationClient');
    expect(load).not.toHaveBeenCalled();
  });
});
