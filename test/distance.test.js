const mockMatrix = jest.fn();
jest.mock('@googlemaps/google-maps-services-js', () => ({ Client: jest.fn(() => ({ distancematrix: (...a) => mockMatrix(...a) })) }));
jest.mock('../src/lib/cache', () => ({ get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue(true) }));

const distance = require('../src/lib/distance');
const A = { lat: 52.3791, lng: 4.9003 };
const B = { lat: 52.3389, lng: 4.8729 };
const C = { lat: 52.0907, lng: 5.1214 };
const el = (m, s) => ({ status: 'OK', distance: { value: m }, duration: { value: s } });

beforeEach(() => {
  jest.clearAllMocks();
  distance._clearCache();
  process.env.GOOGLE_DISTANCE_MATRIX_API_KEY = 'k';
});
afterAll(() => delete process.env.GOOGLE_DISTANCE_MATRIX_API_KEY);

describe('distanceAndDuration', () => {
  test('no key: null and no request', async () => {
    delete process.env.GOOGLE_DISTANCE_MATRIX_API_KEY;
    expect(await distance.distanceAndDuration(A, B)).toBeNull();
    expect(mockMatrix).not.toHaveBeenCalled();
  });
  test('returns road metres and seconds, and a repeat is served from cache', async () => {
    mockMatrix.mockResolvedValue({ data: { rows: [{ elements: [el(6400, 780)] }] } });
    expect(await distance.distanceAndDuration(A, B)).toEqual({ distanceMeters: 6400, durationSeconds: 780 });
    expect(await distance.distanceAndDuration(A, B)).toEqual({ distanceMeters: 6400, durationSeconds: 780 });
    expect(mockMatrix).toHaveBeenCalledTimes(1);
    expect(mockMatrix.mock.calls[0][0].timeout).toBeGreaterThan(0);
  });
  test('API errors and unroutable pairs give null, never throw', async () => {
    mockMatrix.mockRejectedValueOnce(new Error('boom'));
    expect(await distance.distanceAndDuration(A, B)).toBeNull();
    mockMatrix.mockResolvedValueOnce({ data: { rows: [{ elements: [{ status: 'ZERO_RESULTS' }] }] } });
    expect(await distance.distanceAndDuration(A, C)).toBeNull();
    expect(await distance.distanceAndDuration(null, B)).toBeNull();
  });
});

describe('legMatrix', () => {
  test('one request covers all pairs; the lookup is directional', async () => {
    mockMatrix.mockResolvedValue({
      data: { rows: [
        { elements: [el(0, 0), el(6400, 780), el(41000, 2900)] },
        { elements: [el(6500, 800), el(0, 0), el(38000, 2700)] },
        { elements: [el(41500, 3000), el(38500, 2800), el(0, 0)] },
      ] },
    });
    const m = await distance.legMatrix([A, B, C, A]); // duplicate is folded
    expect(m.requests).toBe(1);
    expect(m.routed).toBe(6);
    expect(m.get(A, B)).toEqual({ distanceMeters: 6400, durationSeconds: 780 });
    expect(m.get(B, A)).toEqual({ distanceMeters: 6500, durationSeconds: 800 });
    expect(m.get(A, A)).toBeNull();
  });
  test('a second matrix over the same points costs no request', async () => {
    mockMatrix.mockResolvedValue({ data: { rows: [{ elements: [el(0, 0), el(1, 1)] }, { elements: [el(2, 2), el(0, 0)] }] } });
    await distance.legMatrix([A, B]);
    await distance.legMatrix([A, B]);
    expect(mockMatrix).toHaveBeenCalledTimes(1);
  });
  test('no key, one point, too many points or an API failure: empty lookup, callers estimate', async () => {
    mockMatrix.mockRejectedValue(new Error('down'));
    expect((await distance.legMatrix([A, B])).routed).toBe(0);
    expect((await distance.legMatrix([A])).get(A, B)).toBeNull();
    const many = Array.from({ length: 50 }, (_, i) => ({ lat: 52 + i / 100, lng: 5 }));
    expect((await distance.legMatrix(many)).requests).toBe(0);
    delete process.env.GOOGLE_DISTANCE_MATRIX_API_KEY;
    expect((await distance.legMatrix([A, B])).requests).toBe(0);
  });
});
