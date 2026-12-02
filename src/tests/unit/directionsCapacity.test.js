const { createDirectionsQuota } = require('../../integrations/openRouteService/directionsQuota');
const { createDirectionsCache } = require('../../integrations/openRouteService/directionsCache');

const config = { perMinute: 4, perDay: 6, concurrency: 2, reserveMinute: 1, reserveDay: 2 };
const HEADERS = (values) => new Headers(values);

function harness(overrides = {}) {
  let time = 1700000000000;
  const quota = createDirectionsQuota({ ...config, ...overrides }, null, () => time);
  return {
    quota,
    advance: (delta) => {
      time += delta;
    },
    async send(optional) {
      const result = await quota.acquire('same-key', optional);
      if (result.id) await quota.release('same-key', result.id);
      return result;
    }
  };
}

describe('shared ORS Directions capacity', () => {
  it('reserves the last minute slot for a basic request and rolls after 60 seconds', async () => {
    const timer = harness();
    await timer.send(true);
    await timer.send(true);
    await timer.send(true);
    expect(await timer.send(true)).toEqual({ denied: true });
    expect(await timer.send(false)).toHaveProperty('id');
    timer.advance(59_999);
    expect(await timer.send(false)).toEqual({ denied: true });
    timer.advance(1);
    expect(await timer.send(false)).toHaveProperty('id');
  });

  it('keeps daily usage until the first call is 24 hours old', async () => {
    const timer = harness({ perDay: 2, reserveDay: 1 });
    await timer.send(true);
    expect(await timer.send(true)).toEqual({ denied: true });
    await timer.send(false);
    timer.advance(86_400_000 - 1);
    expect(await timer.send(false)).toEqual({ denied: true });
    timer.advance(1);
    expect(await timer.send(true)).toHaveProperty('id');
  });

  it('accounts for simultaneous requests, provider reset headers and HTTP 429 cooldown', async () => {
    const { quota, advance } = harness();
    const results = await Promise.all([1, 2, 3].map(() => quota.acquire('key', false)));
    expect(results.filter(({ busy }) => busy)).toHaveLength(1);
    await quota.release('key', results[0].id, {
      status: 429,
      headers: HEADERS({ 'retry-after': '5' })
    });
    expect(await quota.acquire('key', false)).toEqual({ denied: true });
    advance(5000);
    await quota.release('key', results[1].id, {
      status: 403,
      quotaExceeded: true,
      headers: HEADERS({ 'x-ratelimit-reset': '1700000060' })
    });
    expect(await quota.acquire('key', false)).toEqual({ denied: true });
    advance(55_000);
    expect(await quota.acquire('key', false)).toHaveProperty('id');
  });
});

describe('Directions geometry cache', () => {
  it('shares in-flight and completed responses, then expires them', async () => {
    let now = 0;
    const cache = createDirectionsCache({ cacheSeconds: 2, cacheEntries: 2 }, () => now);
    const fetchRoutes = jest.fn().mockResolvedValue([{ geometry: {} }]);
    await Promise.all([cache.get('A->B', fetchRoutes), cache.get('A->B', fetchRoutes)]);
    await cache.get('A->B', fetchRoutes);
    expect(fetchRoutes).toHaveBeenCalledTimes(1);
    await cache.get('B->A', fetchRoutes);
    now = 2000;
    await cache.get('A->B', fetchRoutes);
    expect(fetchRoutes).toHaveBeenCalledTimes(3);
  });
});
