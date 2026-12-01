const { createCandidateSet, hasBacktracking } = require('../../domain/routes/candidateGeometry');
const { selectWeightedRoute } = require('../../domain/routes/weightedRouteSelection');
const { searchRouteCandidates } = require('../../services/routing/searchRouteCandidates');

const geometry = (detour) => ({
  type: 'LineString',
  coordinates: [
    [-0.9, 41.65],
    [-0.89, 41.65 + detour],
    [-0.88, 41.65]
  ]
});
const route = (i, sun, duration) => ({
  geometry: geometry(i * 0.001),
  duration,
  distance: 1800 + i * 50,
  exposure: { status: 'available', sunPercentage: sun, shadePercentage: 100 - sun }
});
const config = { target: 5, maxCalls: 6, latencyMs: 4500, waypointLimit: 2 };
const first = route(0, 70, 600);
const second = route(1, 60, 630);
const third = route(2, 25, 690);
const fourth = route(3, 10, 800);
const weights = { shade: 50 };
const request = {
  evaluator: { points: {}, result: () => ({}) },
  weights,
  weightFactor: 1.25,
  maxExtraSeconds: 120,
  evaluate: async (list) => list
};
const counted = (handler) => async (_points, options) => {
  Object.assign(options.budget, { calls: options.budget.calls + 1 });
  return handler(options);
};

describe('candidate geometry', () => {
  it('collapses almost identical geometry but keeps a parallel detour and reversed travel', () => {
    const set = createCandidateSet();
    const jittered = { ...first, geometry: geometry(0.00001) };
    const reversed = {
      ...first,
      geometry: { ...first.geometry, coordinates: [...first.geometry.coordinates].reverse() }
    };
    expect(set.add(first)).toBe(true);
    expect(set.add(jittered)).toBe(false);
    expect(set.add(second)).toBe(true);
    expect(set.add(reversed)).toBe(true);
    expect(
      hasBacktracking({
        coordinates: [...first.geometry.coordinates, ...reversed.geometry.coordinates]
      })
    ).toBe(true);
  });
});

describe('adaptive route search', () => {
  it('can use all six calls and evaluate eleven distinct routes when the pool is still short', async () => {
    let next = 1;
    const candidate = () => {
      const index = next;
      next += 1;
      return route(index, 60 - index * 3, index === 7 || index === 8 ? 940 : 690);
    };
    const profiles = [];
    const waypoint = { lat: 41.65, lng: -0.89 };
    const result = await searchRouteCandidates(
      { ...request, maxExtraSeconds: 300 },
      {
        config: { ...config, target: 10 },
        clock: () => 0,
        alternatives: counted(({ shareFactor, weightFactor }) => {
          profiles.push([shareFactor, weightFactor]);
          return [first, candidate(), candidate()];
        }),
        findWaypoints: async () => [waypoint, { ...waypoint, lng: -0.88 }],
        via: async (points, _, options) => counted(() => [candidate()])(points, options)
      }
    );

    expect(profiles).toEqual([
      [0.8, 1.25],
      [0.6, 1.4],
      [0.7, 1.6],
      [0.5, 1.8]
    ]);
    expect(result.search).toMatchObject({ calls: 6, received: 14, unique: 11, eligible: 9 });
    expect(
      selectWeightedRoute(result.routes, weights, { maxExtraSeconds: 300 }).selected
    ).toMatchObject({ exposure: { sunPercentage: 30 }, duration: 690 });
  });

  it('keeps searching after a five-point improvement and selects the best eligible route', async () => {
    const found = await searchRouteCandidates(request, {
      config,
      findWaypoints: async () => [],
      alternatives: counted(({ shareFactor }) =>
        shareFactor === 0.8 ? [first, second] : [first, third, fourth]
      )
    });
    expect(found.search).toMatchObject({ calls: 3, unique: 4, eligible: 3 });
    expect(selectWeightedRoute(found.routes, weights, { maxExtraSeconds: 120 })).toMatchObject({
      status: 'selected',
      selected: third,
      additionalDurationSeconds: 90
    });
  });

  it('tries a waypoint after two unproductive parameter changes and respects the call budget', async () => {
    const found = await searchRouteCandidates(request, {
      config: { ...config, maxCalls: 4 },
      alternatives: counted(() => [first, second]),
      findWaypoints: async () => [
        { lat: 41.65, lng: -0.89 },
        { lat: 41.65, lng: -0.88 }
      ],
      via: async (_points, _waypoint, options) => {
        Object.assign(options.budget, { calls: options.budget.calls + 1 });
        return [third];
      }
    });
    expect(found.search).toMatchObject({ calls: 4, received: 7, unique: 3 });
  });

  it('falls back to the basic route when exploration quota is reserved', async () => {
    const found = await searchRouteCandidates(request, {
      config,
      alternatives: async () => {
        throw Object.assign(new Error('quota'), { status: 429 });
      },
      fastest: counted(() => first)
    });
    expect(found).toMatchObject({ routes: [first], search: { calls: 1, limitedByQuota: true } });
  });

  it('does not spend more calls when the reference lacks the requested metrics', async () => {
    const found = await searchRouteCandidates(request, {
      config,
      alternatives: counted(() => [{ ...first, exposure: null }, second, third])
    });
    expect(found.search).toMatchObject({ calls: 1, unique: 3 });
    expect(selectWeightedRoute(found.routes, weights, { maxExtraSeconds: 120 }).status).toBe(
      'insufficient_exposure_data'
    );
  });

  it('returns the measured routes if an extra evaluation exceeds its deadline', async () => {
    const evaluate = jest
      .fn()
      .mockResolvedValueOnce([first, second])
      .mockRejectedValue(Object.assign(new Error('timeout'), { status: 504 }));
    const found = await searchRouteCandidates(
      { ...request, evaluate },
      {
        config,
        findWaypoints: async () => [],
        alternatives: counted(({ shareFactor }) =>
          shareFactor === 0.8 ? [first, second] : [third]
        )
      }
    );
    expect(found.routes).toEqual([first, second]);
  });
});
