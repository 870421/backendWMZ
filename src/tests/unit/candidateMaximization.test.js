const { env } = require('../../config/env');
const { searchRouteCandidates } = require('../../services/routing/searchRouteCandidates');

const points = {
  origin: { lat: 41.651, lng: -0.893 },
  destination: { lat: 41.659, lng: -0.875 }
};
const route = (index, sun = 80, extra = index * 10) => ({
  geometry: {
    type: 'LineString',
    coordinates: [
      [points.origin.lng, points.origin.lat],
      [-0.885, 41.655 + index * 0.00055],
      [points.destination.lng, points.destination.lat]
    ]
  },
  duration: 600 + extra,
  distance: 1200 + index * 40,
  exposure: { status: 'available', shadePercentage: 100 - sun, sunPercentage: sun }
});
const first = route(0);
const weights = { shade: 50 };
const input = {
  evaluator: { points, result: () => ({}) },
  weights,
  weightFactor: 1.25,
  maxExtraSeconds: 300,
  evaluate: async (list) => list
};
const config = { maxCalls: 8, target: 10, latencyMs: 2000, waypointLimit: 6, parallel: 2 };
const count = (response) => async (_, options) => {
  Object.assign(options.budget, { calls: options.budget.calls + 1 });
  return response(options);
};

describe('V5 candidate maximization', () => {
  afterEach(() => jest.useRealTimers());

  it('can score at least twenty distinct alternatives and keep the best after the first improvement', async () => {
    let index = 0;
    const next = () => {
      index += 1;
      return route(index, 80 - index * 3);
    };
    const collected = await searchRouteCandidates(
      { ...input, maxExtraSeconds: 600 },
      {
        config: { ...config, maxCalls: 16, target: 20, waypointLimit: 12 },
        readCache: () => [],
        alternatives: count(() => [first, next(), next()]),
        findWaypoints: async () =>
          Array.from({ length: 12 }, (_, slot) => ({ lat: 41.654, lng: -0.891 + slot * 0.001 })),
        via: async (locations, _, options) => count(() => [next()])(locations, options)
      }
    );
    expect(collected.search).toMatchObject({
      stopReason: 'target',
      eligible: expect.any(Number)
    });
    expect(collected.search.eligible).toBeGreaterThanOrEqual(20);
    expect(collected.search.calls).toBeLessThanOrEqual(16);
    expect(collected.search.winnerPosition).toBe(collected.search.unique);
  });

  it('chooses a fourth or later route, filters strict minutes before scoring, and holds the reference fixed', async () => {
    const second = route(1, 72);
    const third = route(2, 77);
    const fourth = route(3, 10);
    const quicker = route(4, 76, -10);
    const tooSlow = route(5, 0, 301);
    const evaluate = jest.fn(input.evaluate);
    const outcome = await searchRouteCandidates(
      { ...input, evaluate },
      {
        config,
        readCache: () => [],
        findWaypoints: async () => [],
        alternatives: count(({ shareFactor }) => {
          if (shareFactor === 0.8) return [first, second, third];
          if (shareFactor === 0.6) return [first, fourth, tooSlow];
          return [quicker, first];
        })
      }
    );
    expect(outcome.referenceRoute).toBe(first);
    expect(outcome.search).toMatchObject({
      unique: 6,
      evaluated: 5,
      eligible: 5,
      withinTime: 5,
      winnerPosition: 4
    });
    expect(evaluate.mock.calls.flatMap(([routes]) => routes)).not.toContain(tooSlow);
  });

  it('retains the best evaluated route when a parallel ORS request runs out of time', async () => {
    jest.useFakeTimers();
    const winner = route(4, 25);
    const pending = searchRouteCandidates(input, {
      config,
      prioritizeWaypoints: false,
      findWaypoints: async () => [],
      readCache: () => [],
      alternatives: count(({ shareFactor }) => {
        if (shareFactor === 0.8) return [first, route(1, 72), route(2, 77)];
        if (shareFactor === 0.6) return [winner];
        return new Promise(() => {});
      })
    });
    await jest.advanceTimersByTimeAsync(config.latencyMs);
    await expect(pending).resolves.toMatchObject({
      search: { calls: 3, unique: 4, winnerPosition: 4, stopReason: 'deadline' }
    });
  });

  it('preserves the fast geometry when the first spatial evaluation times out', async () => {
    jest.useFakeTimers();
    const pending = searchRouteCandidates(
      { ...input, evaluate: () => new Promise(() => {}) },
      {
        config,
        alternatives: count(() => [first, route(1, 20)])
      }
    );
    await jest.advanceTimersByTimeAsync(config.latencyMs);
    await expect(pending).resolves.toMatchObject({
      referenceRoute: { geometry: first.geometry, exposure: { status: 'unavailable' } },
      search: { calls: 1, evaluated: 0, stopReason: 'deadline' }
    });
  });

  it('evaluates cached general alternatives within the deadline even on a one-call budget', async () => {
    const result = await searchRouteCandidates(input, {
      config: { ...config, maxCalls: 1 },
      alternatives: count(() => [first]),
      readCache: () => [
        { profile: { share_factor: 0.8, weight_factor: 1.25 }, routes: [first] },
        { profile: { share_factor: 0.6, weight_factor: 1.4 }, routes: [route(2, 30)] }
      ]
    });
    expect(result.search).toMatchObject({ calls: 1, cacheHits: 1, winnerPosition: 2 });
  });
});

describe('V5 with simulated ORS and the real admission controller', () => {
  const savedFetch = global.fetch;
  const savedKey = env.openRouteServiceApiKey;

  afterEach(() => {
    global.fetch = savedFetch;
    Object.assign(env, { openRouteServiceApiKey: savedKey });
    jest.useRealTimers();
  });

  it.each([1, 5, 10, 20])('adapts optional traffic with %i concurrent users', async (users) => {
    jest.useFakeTimers();
    Object.assign(env, { openRouteServiceApiKey: `test-v5-load-${users}` });
    let simultaneous = 0;
    let peak = 0;
    global.fetch = jest.fn(async (_, { body }) => {
      simultaneous += 1;
      peak = Math.max(peak, simultaneous);
      const { alternative_routes: profile, coordinates } = JSON.parse(body);
      const detour =
        coordinates.length === 3 ? 5 : Math.round((1 - (profile?.share_factor ?? 1)) * 10);
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      simultaneous -= 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          type: 'FeatureCollection',
          features: [first, route(detour)].map(({ geometry, distance, duration }) => ({
            geometry,
            properties: { summary: { distance, duration } }
          }))
        })
      };
    });
    const data = await (async () => {
      const tasks = Array.from({ length: users }, () =>
        searchRouteCandidates(
          {
            ...input,
            evaluate: async (routes) =>
              routes.map((entry) => ({
                ...entry,
                exposure: { status: 'available', shadePercentage: 50, sunPercentage: 50 }
              }))
          },
          {
            config,
            findWaypoints: async () =>
              Array.from({ length: 6 }, (_value, index) => ({
                lat: 41.653 + index * 0.001,
                lng: -0.887
              }))
          }
        )
      );
      await jest.advanceTimersByTimeAsync(2300);
      return Promise.all(tasks);
    })();
    const calls = global.fetch.mock.calls.length;
    if (process.env.ORS_SEARCH_LOAD_REPORT === '1') {
      process.stdout.write(`V5 simulated load: ${users} users, ${calls} calls, peak ${peak}\n`);
    }
    expect(data).toHaveLength(users);
    expect(data.every((output) => output.routes.length >= 1)).toBe(true);
    expect(calls).toBe(data.reduce((total, output) => total + output.search.calls, 0));
    expect(peak).toBeLessThanOrEqual(2);
    expect(calls).toBeLessThanOrEqual(30);
    expect(calls).toBeGreaterThanOrEqual(users);
    if (users === 1) expect(calls).toBe(8);
    if (users >= 10) expect(data.some((output) => output.search.calls === 1)).toBe(true);
  });
});
