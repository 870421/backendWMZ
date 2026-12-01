const { env } = require('../../config/env');
const { candidateSearchConfig } = require('../../config/candidateSearchConfig');
const { directionsQuota, keyHash, quotaError } = require('./directionsQuota');
const { createDirectionsCache } = require('./directionsCache');

const REQUEST_TIMEOUT_MS = 8000;
const cache = createDirectionsCache({
  ...candidateSearchConfig,
  cacheSeconds: env.nodeEnv === 'test' ? 0 : candidateSearchConfig.cacheSeconds
});

function providerError(status, message) {
  return Object.assign(new Error(message), { status });
}

function normalizePoint(point) {
  const lat = point?.lat;
  const lng = point?.lng;

  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw providerError(400, 'Route coordinates are invalid.');
  }

  return [lng, lat];
}

function normalizeGeometry(geometry) {
  if (
    geometry?.type !== 'LineString' ||
    !Array.isArray(geometry.coordinates) ||
    geometry.coordinates.length < 2
  )
    return null;

  const coordinates = geometry.coordinates.map((coordinate) => {
    if (!Array.isArray(coordinate) || coordinate.length < 2) return null;
    const [lng, lat] = coordinate;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
      return null;
    return [lng, lat];
  });

  if (coordinates.some((coordinate) => coordinate === null)) return null;
  return { type: 'LineString', coordinates };
}

function normalizeStep(step) {
  const wayPoints = step?.way_points;
  if (
    typeof step?.instruction !== 'string' ||
    !step.instruction.trim() ||
    !Number.isFinite(step.distance) ||
    step.distance < 0 ||
    !Number.isFinite(step.duration) ||
    step.duration < 0 ||
    !Array.isArray(wayPoints) ||
    wayPoints.length !== 2 ||
    !wayPoints.every((index) => Number.isInteger(index) && index >= 0)
  )
    return null;

  const name = typeof step.name === 'string' ? step.name.trim() : '';
  return {
    instruction: step.instruction.trim(),
    // The provider uses "-" for ways without a name (passages and pedestrian areas in OSM).
    name: name && name !== '-' ? name : null,
    distance: step.distance,
    duration: step.duration,
    wayPoints
  };
}

// Steps complement the route: without them the route is still valid.
function normalizeSteps(route) {
  const segments = route?.properties?.segments;
  if (!Array.isArray(segments)) return [];
  return segments
    .flatMap((segment) => (Array.isArray(segment?.steps) ? segment.steps : []))
    .map(normalizeStep)
    .filter(Boolean);
}

function normalizeRouteFeature(route) {
  const geometry = normalizeGeometry(route?.geometry);
  const distance = route?.properties?.summary?.distance;
  const duration = route?.properties?.summary?.duration;

  if (
    !geometry ||
    !Number.isFinite(distance) ||
    distance < 0 ||
    !Number.isFinite(duration) ||
    duration < 0
  )
    return null;

  return { geometry, distance, duration, steps: normalizeSteps(route) };
}

function normalizeRoutes(data) {
  if (
    data?.type !== 'FeatureCollection' ||
    !Array.isArray(data.features) ||
    data.features.length === 0
  )
    return null;

  const routes = data.features.map(normalizeRouteFeature).filter(Boolean);
  return routes.length ? routes : null;
}

async function acquireSlot(hash, { optional, waitForSlot, deadline }) {
  const until = Math.min(deadline, Date.now() + 1000);
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const lease = await directionsQuota.acquire(hash, optional);
    if (lease.id) return lease;
    if (lease.denied || !waitForSlot || Date.now() >= until) {
      throw Object.assign(quotaError(), { reason: lease.denied ? 'quota' : 'busy' });
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
}

async function fetchRoutes(url, hash, body, options) {
  const { optional = false, waitForSlot = !optional, budget, deadline = Infinity } = options;
  if (Date.now() >= deadline) throw providerError(504, 'Route calculation timed out.');
  if (budget && budget.calls + (budget.pending || 0) >= budget.maxCalls) {
    throw Object.assign(quotaError(), { reason: 'budget' });
  }
  if (budget) Object.assign(budget, { pending: (budget.pending || 0) + 1 });
  let lease;
  try {
    lease = await acquireSlot(hash, { optional, waitForSlot, deadline });
    if (Date.now() >= deadline) {
      await directionsQuota.release(hash, lease.id).catch(() => {});
      throw providerError(504, 'Route calculation timed out.');
    }
    if (budget) {
      Object.assign(budget, { calls: budget.calls + 1 });
      if (optional && lease.remaining !== undefined) {
        Object.assign(budget, {
          remaining: Math.min(budget.remaining ?? Infinity, lease.remaining)
        });
      }
    }
  } finally {
    if (budget) Object.assign(budget, { pending: budget.pending - 1 });
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    Math.min(REQUEST_TIMEOUT_MS, Math.max(1, deadline - Date.now()))
  );
  let observed;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/geo+json',
        Authorization: env.openRouteServiceApiKey,
        'Content-Type': 'application/json'
      },
      body,
      signal: controller.signal
    });
    observed = { headers: response.headers, status: response.status };
    if (response.status === 403) {
      const errorBody = await Promise.resolve()
        .then(() => response.json())
        .catch(() => null);
      observed.quotaExceeded =
        response.headers?.get('x-ratelimit-remaining') === '0' ||
        /quota|rate limit/i.test(errorBody?.error?.message ?? errorBody?.message ?? '');
    }
    if (response.status === 429 || observed.quotaExceeded) throw quotaError();
    if (!response.ok) {
      const error = providerError(502, 'Route provider is unavailable.');
      error.retryable = response.status >= 500;
      throw error;
    }
    const routes = normalizeRoutes(await response.json());
    if (!routes) throw providerError(502, 'Invalid route provider response.');
    return routes;
  } catch (error) {
    if (controller.signal.aborted) {
      throw providerError(504, 'Route calculation timed out. Please try again.');
    }
    if (error.status) throw error;
    throw Object.assign(providerError(502, 'Route provider is unavailable.'), { retryable: true });
  } finally {
    clearTimeout(timer);
    // A failed release expires on its own. Preserve the provider result on a database failure.
    await directionsQuota.release(hash, lease.id, observed).catch(() => {});
  }
}

function providerScope() {
  const baseUrl = env.openRouteServiceDirectionsBaseUrl.replace(/\/$/, '');
  const url = `${baseUrl}/foot-walking/geojson`;
  const hash = keyHash(env.openRouteServiceApiKey);
  return { hash, url, scope: `${hash}:${url}` };
}

function cachedWalkingAlternatives({ origin, destination }) {
  if (!env.openRouteServiceApiKey) return [];
  const { scope } = providerScope();
  return cache.list(
    `${scope}:${JSON.stringify([normalizePoint(origin), normalizePoint(destination)])}`
  );
}

async function requestWalkingRoutes(
  { origin, destination, alternativeRoutes, waypoint },
  options = {}
) {
  if (!env.openRouteServiceApiKey) {
    throw providerError(503, 'Route calculation is not configured.');
  }

  const coordinates = [
    normalizePoint(origin),
    ...(waypoint ? [normalizePoint(waypoint)] : []),
    normalizePoint(destination)
  ];
  const { url, hash, scope } = providerScope();
  const body = JSON.stringify({
    coordinates,
    preference: 'fastest',
    instructions: true,
    language: 'es',
    ...(alternativeRoutes ? { alternative_routes: alternativeRoutes } : {}),
    ...(waypoint ? { radiuses: [-1, 25, -1] } : {})
  });
  const fetchOnce = () => fetchRoutes(url, hash, body, options);
  const group = alternativeRoutes ? `${scope}:${JSON.stringify(coordinates)}` : undefined;
  const fetchWithRetry = async () => {
    try {
      return await fetchOnce();
    } catch (error) {
      const { retry, budget, deadline = Infinity } = options;
      const retryFits = !budget || budget.calls + (budget.pending || 0) < budget.maxCalls;
      if (!retry || !error.retryable || !retryFits || deadline - Date.now() < 600) throw error;
      return fetchOnce();
    }
  };
  return cache.get(`${scope}:${body}`, fetchWithRetry, {
    group,
    profile: alternativeRoutes,
    onReuse: options.onReuse
  });
}

async function getFastestWalkingRoute(points, options) {
  const [fastest] = await requestWalkingRoutes(points, options);
  return fastest;
}

// ORS applies weightFactor to its relative routing cost. The user's minutes are checked locally.
async function getAlternativeWalkingRoutes(
  points,
  { weightFactor = 1.25, shareFactor = 0.8, targetCount = 3, ...options } = {}
) {
  return requestWalkingRoutes(
    {
      ...points,
      alternativeRoutes: {
        target_count: targetCount,
        weight_factor: weightFactor,
        share_factor: shareFactor
      }
    },
    options
  );
}

function getWalkingRouteVia(points, waypoint, options) {
  return requestWalkingRoutes({ ...points, waypoint }, options);
}

module.exports = {
  cachedWalkingAlternatives,
  getAlternativeWalkingRoutes,
  getFastestWalkingRoute,
  getWalkingRouteVia
};
