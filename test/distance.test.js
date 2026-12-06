jest.mock('../src/lib/cache', () => ({ get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue(true) }));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const distance = require('../src/lib/distance');
const A = { lat: 52.3791, lng: 4.9003 };
const B = { lat: 52.3389, lng: 4.8729 };
const C = { lat: 52.0907, lng: 5.1214 };

// A Routes API element, and a fetch response carrying a list of them.
const el = (o, d, m, s) => ({ originIndex: o, destinationIndex: d, status: {}, distanceMeters: m, duration: `${s}s`, condition: 'ROUTE_EXISTS' });
const reply = (elements, status = 200) => ({ ok: status < 400, status, statusText: 'x', text: async () => JSON.stringify(elements) });
const sent = (n = 0) => ({ url: global.fetch.mock.calls[n][0], init: global.fetch.mock.calls[n][1], body: JSON.parse(global.fetch.mock.calls[n][1].body) });

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = jest.fn();
  distance._clearCache();
  process.env.GOOGLE_DISTANCE_MATRIX_API_KEY = 'k';
  delete process.env.GOOGLE_ROUTES_API_KEY;
});
afterAll(() => { delete process.env.GOOGLE_DISTANCE_MATRIX_API_KEY; });

describe('request to the Routes API', () => {
  test('POSTs waypoints with the key and a field mask, free-flow driving', async () => {
    global.fetch.mockResolvedValue(reply([el(0, 0, 6400, 780)]));
    await distance.distanceAndDuration(A, B);
    const { url, init, body } = sent();
    expect(url).toBe('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix');
    expect(init.headers['X-Goog-Api-Key']).toBe('k');
    expect(init.headers['X-Goog-FieldMask']).toBe('originIndex,destinationIndex,duration,distanceMeters,status,condition');
    expect(body).toEqual({
      origins: [{ waypoint: { location: { latLng: { latitude: A.lat, longitude: A.lng } } } }],
      destinations: [{ waypoint: { location: { latLng: { latitude: B.lat, longitude: B.lng } } } }],
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_UNAWARE',
    });
  });
  test('GOOGLE_ROUTES_API_KEY works as an alias for the key', async () => {
    delete process.env.GOOGLE_DISTANCE_MATRIX_API_KEY;
    process.env.GOOGLE_ROUTES_API_KEY = 'r';
    global.fetch.mockResolvedValue(reply([el(0, 0, 1, 1)]));
    expect(distance.isEnabled()).toBe(true);
    await distance.distanceAndDuration(A, B);
    expect(sent().init.headers['X-Goog-Api-Key']).toBe('r');
  });
});

describe('distanceAndDuration', () => {
  test('no key: null and no request', async () => {
    delete process.env.GOOGLE_DISTANCE_MATRIX_API_KEY;
    expect(await distance.distanceAndDuration(A, B)).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });
  test('returns road metres and seconds, and a repeat is served from cache', async () => {
    global.fetch.mockResolvedValue(reply([el(0, 0, 6400, 780)]));
    expect(await distance.distanceAndDuration(A, B)).toEqual({ distanceMeters: 6400, durationSeconds: 780 });
    expect(await distance.distanceAndDuration(A, B)).toEqual({ distanceMeters: 6400, durationSeconds: 780 });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
  test('rounds fractional seconds', async () => {
    global.fetch.mockResolvedValue(reply([{ ...el(0, 0, 100, 0), duration: '780.6s' }]));
    expect((await distance.distanceAndDuration(A, B)).durationSeconds).toBe(781);
  });
  test('API errors and unroutable pairs give null, never throw', async () => {
    global.fetch.mockRejectedValueOnce(new Error('boom'));
    expect(await distance.distanceAndDuration(A, B)).toBeNull();
    global.fetch.mockResolvedValueOnce(reply({ error: { message: 'Routes API has not been used in project' } }, 403));
    expect(await distance.distanceAndDuration(A, B)).toBeNull();
    global.fetch.mockResolvedValueOnce(reply([{ originIndex: 0, destinationIndex: 0, status: {}, condition: 'ROUTE_NOT_FOUND' }]));
    expect(await distance.distanceAndDuration(A, C)).toBeNull();
    global.fetch.mockResolvedValueOnce(reply([{ originIndex: 0, destinationIndex: 0, status: { code: 3, message: 'bad' } }]));
    expect(await distance.distanceAndDuration(B, C)).toBeNull();
    expect(await distance.distanceAndDuration(null, B)).toBeNull();
  });
});

describe('legMatrix', () => {
  test('one request covers all pairs, matched by index even when the answer is out of order', async () => {
    global.fetch.mockResolvedValue(reply([
      el(2, 1, 38500, 2800), el(0, 1, 6400, 780), el(1, 0, 6500, 800), el(0, 2, 41000, 2900),
      el(1, 2, 38000, 2700), el(2, 0, 41500, 3000), el(0, 0, 0, 0), el(1, 1, 0, 0), el(2, 2, 0, 0),
    ]));
    const m = await distance.legMatrix([A, B, C, A]); // duplicate is folded
    expect(m.requests).toBe(1);
    expect(m.routed).toBe(6);
    expect(m.get(A, B)).toEqual({ distanceMeters: 6400, durationSeconds: 780 });
    expect(m.get(B, A)).toEqual({ distanceMeters: 6500, durationSeconds: 800 });
    expect(m.get(C, B)).toEqual({ distanceMeters: 38500, durationSeconds: 2800 });
    expect(m.get(A, A)).toBeNull();
    expect(sent().body.origins).toHaveLength(3);
  });
  test('a second matrix over the same points costs no request', async () => {
    global.fetch.mockResolvedValue(reply([el(0, 1, 1, 1), el(1, 0, 2, 2)]));
    await distance.legMatrix([A, B]);
    await distance.legMatrix([A, B]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
  test('no key, one point, too many points or an API failure: empty lookup, callers estimate', async () => {
    global.fetch.mockRejectedValue(new Error('down'));
    expect((await distance.legMatrix([A, B])).routed).toBe(0);
    expect((await distance.legMatrix([A])).get(A, B)).toBeNull();
    const many = Array.from({ length: 50 }, (_, i) => ({ lat: 52 + i / 100, lng: 5 }));
    expect((await distance.legMatrix(many)).requests).toBe(0);
    delete process.env.GOOGLE_DISTANCE_MATRIX_API_KEY;
    expect((await distance.legMatrix([A, B])).requests).toBe(0);
  });
  test('a bigger set is split into blocks of at most 10 x 10', async () => {
    global.fetch.mockResolvedValue(reply([]));
    const pts = Array.from({ length: 12 }, (_, i) => ({ lat: 52 + i / 100, lng: 5 }));
    await distance.legMatrix(pts);
    for (let n = 0; n < global.fetch.mock.calls.length; n++) {
      const b = sent(n).body;
      expect(b.origins.length * b.destinations.length).toBeLessThanOrEqual(100);
    }
  });
});
