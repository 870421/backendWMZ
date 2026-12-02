const { env } = require('./env');

function boundedInteger(name, fallback, min, max) {
  const parsed = Number(process.env[name]);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

const candidateSearchConfig = Object.freeze({
  perMinute: boundedInteger('ORS_DIRECTIONS_PER_MINUTE', 35, 1, 40),
  perDay: boundedInteger('ORS_DIRECTIONS_PER_DAY', 1800, 1, 2000),
  concurrency: boundedInteger('ORS_DIRECTIONS_CONCURRENCY', 2, 1, 2),
  reserveMinute: boundedInteger('ORS_DIRECTIONS_RESERVE_MINUTE', 5, 0, 39),
  reserveDay: boundedInteger('ORS_DIRECTIONS_RESERVE_DAY', 100, 0, 1999),
  maxCalls: boundedInteger('ORS_SEARCH_MAX_CALLS', 16, 1, 16),
  target: boundedInteger('ORS_SEARCH_TARGET', 20, 3, 30),
  latencyMs: boundedInteger('ORS_SEARCH_LATENCY_MS', 10000, 500, 10000),
  waypointLimit: boundedInteger('ORS_SEARCH_WAYPOINTS', 12, 0, 18),
  parallel: boundedInteger('ORS_SEARCH_PARALLEL', 2, 1, 2),
  cacheSeconds: boundedInteger('ORS_DIRECTIONS_CACHE_SECONDS', 120, 0, 600),
  cacheEntries: boundedInteger('ORS_DIRECTIONS_CACHE_ENTRIES', 48, 1, 128),
  sharedQuota: env.nodeEnv !== 'test'
});

module.exports = { candidateSearchConfig };
