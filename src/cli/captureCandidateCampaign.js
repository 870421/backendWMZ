/* eslint-disable no-await-in-loop */
const { writeFile, readFile } = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { env } = require('../config/env');
const { sequelize } = require('../config/database');
const { alternativesWeightFactor } = require('../domain/routes/routePreferences');
const {
  getAlternativeWalkingRoutes,
  getWalkingRouteVia
} = require('../integrations/openRouteService/directionsClient');
const { prepareRouteEvaluation } = require('../services/routing/routeCandidates');
const { findRouteWaypoints } = require('../services/routing/routeWaypoints');
const { INITIAL_SHARE, EXTRA_PROFILES } = require('../services/routing/candidateProfiles');
const { trips, WEATHER } = require('./candidateTrips');

const WINDOW_LIMIT = 25;
const CAMPAIGN_LIMIT = 300;
const directionalKey = ({ shareFactor, weightFactor, targetCount = 3 }) =>
  [shareFactor, weightFactor, targetCount].join('/');

async function captureTrip(trip, capture) {
  const { input } = trip;
  const marginal = input.extraMinutes * 60;
  const evaluator = prepareRouteEvaluation(input, {
    includeShade: Boolean(input.weights.shade || input.weights.sun)
  });
  const initial = {
    shareFactor: INITIAL_SHARE,
    weightFactor: alternativesWeightFactor(input.extraMinutes)
  };
  const profiles = [
    { ...initial, targetCount: 2 },
    initial,
    ...EXTRA_PROFILES.filter((p) => p.minSeconds <= marginal)
  ];
  const profilesData = {};
  const waypointsData = [];
  for (const profile of profiles) {
    profilesData[directionalKey(profile)] = await capture(() =>
      getAlternativeWalkingRoutes(evaluator.points, { ...profile, optional: true })
    );
  }
  const reference = profilesData[directionalKey(initial)].routes[0];
  if (reference) {
    const available = [
      ...new Map(
        Object.entries(profilesData)
          .slice(1, 5)
          .flatMap(([, value]) => value.routes)
          .map((route) => [JSON.stringify(route.geometry.coordinates), route])
      ).values()
    ];
    const waypoints = await findRouteWaypoints({
      reference,
      candidates: available,
      evaluator,
      weights: input.weights,
      wind: WEATHER,
      extraSeconds: marginal,
      limit: 6,
      remainingMs: () => 10_000
    });
    for (const waypoint of waypoints) {
      const observed = await capture(() =>
        getWalkingRouteVia(evaluator.points, waypoint, { optional: true })
      );
      waypointsData.push({ waypoint, ...observed });
    }
  }
  return { ...trip, profiles: profilesData, waypoints: waypointsData };
}

async function main(output) {
  if (
    !process.argv.includes('--real') ||
    !output?.startsWith('/tmp/') ||
    !env.openRouteServiceApiKey ||
    env.nodeEnv !== 'development' ||
    new URL(env.databaseUrl).hostname !== 'localhost' ||
    new URL(env.openRouteServiceDirectionsBaseUrl).hostname !== 'api.heigit.org'
  ) {
    throw new Error('Use --real /tmp/<filename>.json with a local development database and key.');
  }
  const data = await readFile(output, 'utf8')
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === 'ENOENT') return { requests: [], trips: [] };
      throw error;
    });
  const providerFetch = global.fetch;
  global.fetch = async (url, options) => {
    if (data.requests.length >= CAMPAIGN_LIMIT) throw new Error('Campaign call limit.');
    const row = { time: Date.now() };
    data.requests.push(row);
    const response = await providerFetch(url, options);
    Object.assign(row, { status: response.status });
    return response;
  };
  async function capture(send) {
    const recent = data.requests.filter(({ time }) => Date.now() - time < 60_000);
    if (recent.length >= WINDOW_LIMIT) await delay(60_100 - (Date.now() - recent[0].time));
    const start = performance.now();
    try {
      const routes = await send();
      return { durationMs: Math.max(1, Math.round(performance.now() - start)), routes };
    } catch (error) {
      if (
        error.status === 429 ||
        data.requests.some(({ status }) => [401, 403, 429].includes(status))
      )
        throw error;
      return {
        durationMs: Math.max(1, Math.round(performance.now() - start)),
        routes: [],
        error: error.status ?? 502
      };
    }
  }

  for (const trip of trips) {
    if (data.trips.some(({ name }) => name === trip.name)) {
      // Checkpoint already captured.
    } else {
      try {
        data.trips.push(await captureTrip(trip, capture));
      } finally {
        await writeFile(output, JSON.stringify(data), { mode: 0o600 });
      }
      process.stderr.write(
        `Captured ${data.trips.length}/30 trips, ${data.requests.length} Directions calls\n`
      );
    }
  }
}

main(process.argv[3])
  .catch((error) => {
    process.stderr.write(
      `Capture stopped (${error.status ?? error.original?.code ?? error.name})\n`
    );
    process.exitCode = 1;
  })
  .finally(() => sequelize.close());
