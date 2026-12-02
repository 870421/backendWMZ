const { candidateSearchConfig } = require('../../config/candidateSearchConfig');
const { createCandidateSet, hasBacktracking } = require('../../domain/routes/candidateGeometry');
const {
  exposurePenalty,
  hasRequiredExposure,
  MIN_IMPROVEMENT_PERCENTAGE_POINTS
} = require('../../domain/routes/weightedRouteSelection');
const {
  getAlternativeWalkingRoutes,
  getFastestWalkingRoute,
  getWalkingRouteVia
} = require('../../integrations/openRouteService/directionsClient');
const { findRouteWaypoints } = require('./routeWaypoints');

// Historical V4 reference for the experiment. Production uses searchRouteCandidates.js.
function quality(routes, weights, maxExtraSeconds) {
  const reference = routes.reduce((best, route) => (route.duration < best.duration ? route : best));
  const eligible = routes.filter(
    (route) =>
      route.duration <= reference.duration + maxExtraSeconds && hasRequiredExposure(route, weights)
  );
  const best = Math.min(...eligible.map((route) => exposurePenalty(route, weights)));
  return { reference, eligible: eligible.length, best };
}

async function searchRouteCandidates(
  { evaluator, evaluate, weights, wind, weightFactor, maxExtraSeconds },
  {
    alternatives = getAlternativeWalkingRoutes,
    fastest = getFastestWalkingRoute,
    via = getWalkingRouteVia,
    findWaypoints = findRouteWaypoints,
    config = candidateSearchConfig,
    clock = Date.now
  } = {}
) {
  const start = clock();
  const deadline = start + config.latencyMs;
  const remainingMs = () => Math.max(0, deadline - clock());
  const budget = { calls: 0, maxCalls: config.maxCalls };
  const seen = createCandidateSet();
  const routes = [];
  let received = 0;
  let backtracking = 0;
  let duplicates = 0;
  let responses = 0;
  let limitedByQuota = false;
  let stalled = 0;
  const canRequest = () =>
    !limitedByQuota && remainingMs() >= 500 && budget.calls < budget.maxCalls;

  async function addCandidates(fetchCandidates, fromWaypoint = false, expanded = false) {
    const candidates = await fetchCandidates();
    received += candidates.length;
    responses += 1;
    const unique = [...candidates]
      .sort((a, b) => a.duration - b.duration)
      .filter((route) => {
        if (!fromWaypoint || !hasBacktracking(route.geometry)) return true;
        backtracking += 1;
        return false;
      })
      .filter((route) => {
        if (seen.add(route)) return true;
        duplicates += 1;
        return false;
      });
    if (unique.length) routes.push(...(await evaluate(unique, expanded ? remainingMs : undefined)));
    return unique.length;
  }

  try {
    await addCandidates(() =>
      alternatives(evaluator.points, {
        weightFactor,
        shareFactor: 0.8,
        targetCount: 3,
        optional: true,
        budget,
        deadline: Math.min(deadline, start + 2500)
      })
    );
  } catch (error) {
    if (![429, 502, 504].includes(error.status) || (error.status === 504 && responses > 0))
      throw error;
    if (budget.calls >= budget.maxCalls) throw error;
    limitedByQuota = error.status === 429;
  }
  if (!routes.length) {
    await addCandidates(async () => [await fastest(evaluator.points, { budget })]);
  }

  function needsCandidates({ reference, eligible, best }) {
    return (
      canRequest() &&
      eligible < config.target &&
      hasRequiredExposure(reference, weights) &&
      exposurePenalty(reference, weights) >= MIN_IMPROVEMENT_PERCENTAGE_POINTS &&
      best > 0.5
    );
  }

  const canExpand = () => stalled < 2 && needsCandidates(quality(routes, weights, maxExtraSeconds));

  async function tryExtra(fetchCandidates, fromWaypoint) {
    try {
      const before = quality(routes, weights, maxExtraSeconds);
      const unique = await addCandidates(fetchCandidates, fromWaypoint, true);
      const after = quality(routes, weights, maxExtraSeconds);
      stalled =
        unique && (after.eligible > before.eligible || after.best < before.best - 0.5)
          ? 0
          : stalled + 1;
    } catch (error) {
      if (![429, 502, 504].includes(error.status)) throw error;
      limitedByQuota ||= error.status === 429;
      stalled += 1;
    }
  }

  const options = { optional: true, budget, deadline };
  if (canExpand()) {
    await tryExtra(() =>
      alternatives(evaluator.points, {
        ...options,
        shareFactor: 0.6,
        weightFactor: 1.4
      })
    );
  }
  if (maxExtraSeconds >= 120 && canExpand()) {
    await tryExtra(() =>
      alternatives(evaluator.points, {
        ...options,
        shareFactor: 0.7,
        weightFactor: 1.6
      })
    );
  }

  const beforeWideSearch = quality(routes, weights, maxExtraSeconds);
  if (
    maxExtraSeconds >= 300 &&
    needsCandidates(beforeWideSearch) &&
    (stalled < 2 || beforeWideSearch.eligible <= 3)
  ) {
    await tryExtra(() =>
      alternatives(evaluator.points, {
        ...options,
        shareFactor: 0.5,
        weightFactor: 1.8
      })
    );
  }

  // A plateau in ORS's alternatives may be the reason to try a different generation method.
  const current = quality(routes, weights, maxExtraSeconds);
  if (config.waypointLimit && maxExtraSeconds >= 120 && needsCandidates(current)) {
    const waypoints = await findWaypoints({
      reference: current.reference,
      candidates: routes,
      evaluator,
      weights,
      wind,
      extraSeconds: maxExtraSeconds,
      limit: config.waypointLimit,
      remainingMs
    }).catch((error) => {
      if (error.status === 504) return [];
      throw error;
    });
    stalled = 0;
    for (const waypoint of waypoints) {
      if (!canExpand()) break;
      // The next waypoint is only attempted after checking the result of the previous one.
      // eslint-disable-next-line no-await-in-loop
      await tryExtra(() => via(evaluator.points, waypoint, { ...options, retry: true }), true);
    }
  }

  return {
    routes,
    ...evaluator.result(),
    search: {
      calls: budget.calls,
      received,
      duplicates,
      backtracking,
      unique: routes.length,
      eligible: quality(routes, weights, maxExtraSeconds).eligible,
      limitedByQuota
    }
  };
}

module.exports = { searchRouteCandidates };
