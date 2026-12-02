const { candidateSearchConfig } = require('../../config/candidateSearchConfig');
const { createCandidateSet, hasBacktracking } = require('../../domain/routes/candidateGeometry');
const { unavailableRouteExposure } = require('../../domain/routes/routeExposure');
const { unavailableRouteVegetation } = require('../../domain/routes/routeVegetation');
const {
  hasRequiredExposure,
  selectWeightedRoute
} = require('../../domain/routes/weightedRouteSelection');
const { unavailableRouteWindExposure } = require('../../domain/wind/routeWindExposure');
const {
  cachedWalkingAlternatives,
  getAlternativeWalkingRoutes,
  getFastestWalkingRoute,
  getWalkingRouteVia
} = require('../../integrations/openRouteService/directionsClient');
const { beforeDeadline } = require('../../utils/deadline');
const { EXTRA_PROFILES, INITIAL_SHARE } = require('./candidateProfiles');
const { findRouteWaypoints } = require('./routeWaypoints');

const RECOVERABLE = [429, 502, 504];
let activeSearches = 0;

function requestCapacity(active) {
  if (active >= 10) return 1;
  if (active >= 5) return 3;
  if (active >= 3) return 6;
  if (active >= 2) return 14;
  return Infinity;
}

function unavailableReference(route) {
  return {
    ...route,
    exposure: unavailableRouteExposure('route_deadline'),
    vegetation: unavailableRouteVegetation('route_deadline'),
    windExposure: unavailableRouteWindExposure('route_deadline')
  };
}

async function runSearch(
  { evaluator, evaluate, weights, wind, weightFactor, maxExtraSeconds, deadline: requestDeadline },
  {
    alternatives = getAlternativeWalkingRoutes,
    fastest = getFastestWalkingRoute,
    via = getWalkingRouteVia,
    findWaypoints = findRouteWaypoints,
    readCache = cachedWalkingAlternatives,
    config = candidateSearchConfig,
    clock = Date.now,
    runWithin = beforeDeadline,
    active = () => activeSearches,
    prioritizeWaypoints = true
  }
) {
  const start = clock();
  const deadline = Math.min(requestDeadline ?? Infinity, start + config.latencyMs);
  const remainingMs = () => deadline - clock();
  const budget = { calls: 0, maxCalls: Math.min(config.maxCalls, requestCapacity(active())) };
  const seen = createCandidateSet();
  const routes = [];
  const position = new Map();
  const counts = { received: 0, unique: 0, withinTime: 0, duplicates: 0, backtracking: 0 };
  let reference;
  let stopReason;
  let cacheHits = 0;
  let comparable = 0;
  let limitedByQuota = false;
  let providerBusy = false;
  const pointPair = evaluator.points;
  const profileKey = (share, weight) => `${share}:${weight}`;
  const profilesUsed = new Set([profileKey(INITIAL_SHARE, weightFactor)]);
  const options = {
    budget,
    deadline,
    onReuse: () => {
      cacheHits += 1;
    }
  };
  const optional = { ...options, optional: true };

  function gather(candidates, waypoint = false) {
    counts.received += candidates.length;
    return [...candidates]
      .sort((a, b) => a.duration - b.duration)
      .filter((route) => {
        if (waypoint && hasBacktracking(route.geometry)) {
          counts.backtracking += 1;
          return false;
        }
        if (!seen.add(route)) {
          counts.duplicates += 1;
          return false;
        }
        counts.unique += 1;
        position.set(route.geometry, counts.unique);
        if (route.duration > reference.duration + maxExtraSeconds) return false;
        counts.withinTime += 1;
        return true;
      });
  }

  async function measure(candidates) {
    if (!candidates.length) return;
    try {
      const evaluated = await runWithin(() => evaluate(candidates, remainingMs), remainingMs);
      routes.push(...evaluated);
      comparable += evaluated.filter((route) => hasRequiredExposure(route, weights)).length;
    } catch (error) {
      if (error.status !== 504) throw error;
      stopReason = 'deadline';
    }
  }

  let first;
  try {
    first = await runWithin(
      () =>
        alternatives(pointPair, {
          ...optional,
          weightFactor,
          shareFactor: INITIAL_SHARE,
          targetCount: 3,
          waitForSlot: true,
          deadline: Math.min(deadline, start + 3000)
        }),
      remainingMs
    );
  } catch (error) {
    if (!RECOVERABLE.includes(error.status) || budget.calls >= budget.maxCalls) throw error;
    limitedByQuota = error.status === 429 && error.reason !== 'busy';
    providerBusy = error.reason === 'busy';
  }
  if (!first?.length) {
    first = [await runWithin(() => fastest(pointPair, options), remainingMs)];
  }
  reference = first.reduce((best, route) => (route.duration < best.duration ? route : best));
  const initial = gather(first);
  await measure([reference]);
  // Keep the ORS reference even when its spatial queries exceed the overall deadline.
  const evaluatedReference = routes[0];
  if (!evaluatedReference) routes.push(unavailableReference(reference));
  if (!stopReason) await measure(initial.filter((route) => route !== reference));

  function canExpand() {
    budget.maxCalls = Math.max(budget.calls, Math.min(budget.maxCalls, requestCapacity(active())));
    if (!stopReason && remainingMs() < 500) stopReason = 'deadline';
    if (!stopReason && comparable >= config.target) stopReason = 'target';
    if (!stopReason && !hasRequiredExposure(routes[0], weights))
      stopReason = 'missing_reference_data';
    if (!stopReason && (limitedByQuota || budget.remaining === 0)) stopReason = 'quota';
    if (!stopReason && providerBusy) stopReason = 'provider_busy';
    if (!stopReason && budget.calls >= budget.maxCalls) stopReason = 'calls';
    return !stopReason;
  }

  // General geometries are independent of the current comfort preferences and date.
  if (!stopReason && evaluatedReference && hasRequiredExposure(evaluatedReference, weights)) {
    const saved = readCache(pointPair).filter(({ profile }) => {
      const key = profileKey(profile.share_factor, profile.weight_factor);
      if (profilesUsed.has(key)) return false;
      profilesUsed.add(key);
      cacheHits += 1;
      return true;
    });
    await measure(gather(saved.flatMap(({ routes: cached }) => cached)));
  }

  async function explore(queue) {
    const pending = new Map();
    let next = 0;
    function fillSlots() {
      if (next >= queue.length || !canExpand()) return;
      const parallel = active() >= 3 ? 1 : (config.parallel ?? 1);
      const free = Math.min(
        parallel - pending.size,
        budget.maxCalls - budget.calls - (budget.pending || 0),
        budget.remaining ?? Infinity,
        queue.length - next
      );
      for (let slot = 0; slot < free; slot += 1) {
        const index = next;
        const { request, waypoint = false } = queue[index];
        next += 1;
        pending.set(
          index,
          runWithin(request, remainingMs).then(
            (candidates) => ({ index, candidates, waypoint }),
            (error) => ({ index, error })
          )
        );
      }
    }

    fillSlots();
    while (pending.size) {
      // Refill the provider slot while PostGIS scores the completed candidate batch.
      // Only one evaluation at a time mutates the shared metric caches.
      // eslint-disable-next-line no-await-in-loop
      const { index, candidates, error, waypoint } = await Promise.race(pending.values());
      pending.delete(index);
      if (error) {
        if (!RECOVERABLE.includes(error.status)) throw error;
        if (error.status === 429 && error.reason !== 'budget') {
          limitedByQuota ||= error.reason !== 'busy';
          providerBusy ||= error.reason === 'busy';
        }
        if (remainingMs() <= 0) stopReason = 'deadline';
      } else if (stopReason !== 'deadline') {
        const batch = gather(candidates, waypoint);
        fillSlots();
        // eslint-disable-next-line no-await-in-loop
        await measure(batch);
      }
      fillSlots();
    }
  }

  const profiles = EXTRA_PROFILES.filter(
    (profile) =>
      profile.minSeconds <= maxExtraSeconds &&
      !profilesUsed.has(profileKey(profile.shareFactor, profile.weightFactor))
  );
  const fetchProfile = ({ shareFactor, weightFactor: weight }) => ({
    request: () =>
      alternatives(pointPair, { ...optional, targetCount: 3, shareFactor, weightFactor: weight })
  });
  // Change the shared-length profile once, then use the corridor to find different streets.
  await explore(profiles.splice(0, prioritizeWaypoints ? 1 : 2).map(fetchProfile));
  let viaRequests = [];
  if (config.waypointLimit && maxExtraSeconds >= 120 && canExpand()) {
    let waypoints = [];
    try {
      waypoints = await runWithin(
        () =>
          findWaypoints({
            reference,
            candidates: routes,
            evaluator,
            weights,
            wind,
            extraSeconds: maxExtraSeconds,
            limit: config.waypointLimit,
            remainingMs
          }),
        remainingMs
      );
    } catch (error) {
      if (error.status !== 504) throw error;
      if (remainingMs() <= 0) stopReason = 'deadline';
    }
    viaRequests = waypoints.map((point) => ({
      waypoint: true,
      request: () => via(pointPair, point, optional)
    }));
  }
  // Sample several sectors, then mix wide profiles with the remaining waypoint requests.
  await explore([
    ...viaRequests.slice(0, 4),
    ...profiles.slice(0, 2).map(fetchProfile),
    ...viaRequests.slice(4, 8),
    ...profiles.slice(2).map(fetchProfile),
    ...viaRequests.slice(8)
  ]);
  canExpand();

  const winner = selectWeightedRoute(routes, weights, {
    maxExtraSeconds,
    referenceRoute: routes[0]
  });
  return {
    routes,
    ...evaluator.result(),
    referenceRoute: routes[0],
    search: {
      ...counts,
      calls: budget.calls,
      cacheHits,
      evaluated: routes.length - Number(!evaluatedReference),
      eligible: comparable,
      winnerPosition: winner.selected ? position.get(winner.selected.geometry) : null,
      limitedByQuota,
      stopReason: stopReason || 'sources_exhausted'
    }
  };
}

async function searchRouteCandidates(input, dependencies = {}) {
  activeSearches += 1;
  try {
    return await runSearch(input, dependencies);
  } finally {
    activeSearches -= 1;
  }
}

module.exports = { searchRouteCandidates };
