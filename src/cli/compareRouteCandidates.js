/* eslint-disable no-await-in-loop */
const { setTimeout: delay } = require('node:timers/promises');
const { env } = require('../config/env');
const { sequelize } = require('../config/database');
const { createCandidateSet } = require('../domain/routes/candidateGeometry');
const { alternativesWeightFactor } = require('../domain/routes/routePreferences');
const {
  exposurePenalty,
  hasRequiredExposure,
  selectWeightedRoute
} = require('../domain/routes/weightedRouteSelection');
const {
  getAlternativeWalkingRoutes,
  getWalkingRouteVia
} = require('../integrations/openRouteService/directionsClient');
const { prepareRouteEvaluation } = require('../services/routing/routeCandidates');
const { findRouteWaypoints } = require('../services/routing/routeWaypoints');
const { calculateWeightedRouteComparison } = require('../services/routing/weightedRouteService');
const { searchRouteCandidates: searchV4 } = require('../services/routing/legacyCandidateSearch');

const TRIPS = [
  ['Puerta del Carmen a Plaza del Pilar', [41.6506, -0.8864], [41.6569, -0.8786]],
  ['Plaza de España a Plaza de los Sitios', [41.65, -0.8819], [41.6477, -0.8775]],
  ['Romareda a Plaza Aragón', [41.6364, -0.9009], [41.6465, -0.884]],
  ['Torrero a Plaza Paraíso', [41.6331, -0.8823], [41.6459, -0.8848]],
  ['Plaza San Francisco a Parque Grande', [41.6432, -0.899], [41.6338, -0.8943]],
  ['Delicias a Puerta del Carmen', [41.6586, -0.912], [41.6506, -0.8864]],
  ['Plaza del Pilar a Parque del Agua', [41.6569, -0.8786], [41.6724, -0.9096]],
  ['Plaza de Europa a Aljafería', [41.6602, -0.8934], [41.6563, -0.8965]],
  ['Puente de Piedra a Parque Tío Jorge', [41.6588, -0.8752], [41.6665, -0.8747]],
  ['Universidad a Plaza de España', [41.6424, -0.8985], [41.65, -0.8819]]
];
const PREFERENCES = [
  { shade: 50 },
  { sun: 50 },
  { wind: 50 },
  { vegetation: 50 },
  { shade: 50, vegetation: 50 },
  { shade: 50, wind: 50, vegetation: 50 }
];
const MINUTES = [5, 2, 5, 10, 5, 15, 10, 0, 5, 2];
const WEATHER = { speedKmh: 40, directionDeg: 300 };
const point = ([lat, lng]) => ({ lat, lng });

function penalty(route, weights) {
  return hasRequiredExposure(route, weights) ? exposurePenalty(route, weights) : null;
}

function summarize(measured, weights, maxExtraSeconds) {
  const choice = selectWeightedRoute(measured, weights, { maxExtraSeconds });
  const chosen = choice.selected ?? choice.fastest;
  return {
    valid: measured.filter(
      (route) =>
        route.duration <= choice.fastest.duration + maxExtraSeconds &&
        hasRequiredExposure(route, weights)
    ).length,
    fastest: penalty(choice.fastest, weights),
    chosen: penalty(chosen, weights),
    additionalMinutes: (chosen.duration - choice.fastest.duration) / 60,
    status: choice.status
  };
}

async function compare(input, variant, counts) {
  const t = performance.now();
  const cpu = process.cpuUsage();
  const memory = process.memoryUsage().rss;
  const startCalls = counts.length;
  const min = input.extraMinutes;
  const maxExtraSeconds = min * 60;
  const { weights } = input;
  let candidates;
  let result;
  const alternatives = (points, shareFactor, weightFactor, targetCount = 3) =>
    getAlternativeWalkingRoutes(points, { shareFactor, weightFactor, targetCount, optional: true });

  if (variant === 'V4' || variant === 'V4-warm') {
    result = await calculateWeightedRouteComparison(input, {
      candidateSearch: (request) =>
        searchV4(request, {
          config: { maxCalls: 6, target: 10, latencyMs: 6500, waypointLimit: 2 }
        })
    });
  } else {
    const evaluator = prepareRouteEvaluation(input, {
      includeShade: Boolean(weights.shade || weights.sun),
      includeVegetation: Boolean(weights.vegetation)
    });
    const initial = await alternatives(
      evaluator.points,
      0.8,
      alternativesWeightFactor(min),
      variant === 'V0' ? 2 : 3
    );
    candidates = [...initial];
    if (variant === 'V2' || variant === 'V3') {
      candidates.push(...(await alternatives(evaluator.points, 0.6, 1.4)));
      candidates.push(...(await alternatives(evaluator.points, 0.7, 1.6)));
    }
    if (variant === 'V3') {
      const waypoints = await findRouteWaypoints({
        reference: initial[0],
        candidates,
        evaluator,
        weights,
        wind: WEATHER,
        extraSeconds: maxExtraSeconds,
        limit: 2,
        remainingMs: () => 10_000
      });
      for (const waypoint of waypoints) {
        try {
          candidates.push(
            ...(await getWalkingRouteVia(evaluator.points, waypoint, { optional: true }))
          );
        } catch (error) {
          if (error.status !== 502) throw error;
        }
      }
    }
    const seen = createCandidateSet();
    const unique = candidates.filter(seen.add);
    let measured;
    result = await calculateWeightedRouteComparison(input, {
      candidateSearch: async ({ evaluator: live, evaluate }) => {
        measured = await evaluate(unique);
        return { routes: measured, ...live.result() };
      }
    });
    result.candidateSearch = {
      received: candidates.length,
      unique: unique.length,
      eligible: summarize(measured, weights, maxExtraSeconds).valid
    };
  }
  const elapsedCpu = process.cpuUsage(cpu);
  return {
    variant,
    networkCalls: counts.length - startCalls,
    received: result.candidateSearch.received,
    unique: result.candidateSearch.unique,
    valid: result.candidateSearch.eligible,
    fastest: penalty(result.fastest, weights),
    chosen: penalty(result.selected ?? result.fastest, weights),
    extraMinutes: (result.additionalDurationSeconds ?? 0) / 60,
    status: result.status,
    latencyMs: Math.round(performance.now() - t),
    cpuMs: (elapsedCpu.user + elapsedCpu.system) / 1000,
    rssDeltaBytes: process.memoryUsage().rss - memory
  };
}

async function main() {
  if (
    !process.argv.includes('--real') ||
    !env.openRouteServiceApiKey ||
    new URL(env.openRouteServiceDirectionsBaseUrl).hostname !== 'api.heigit.org' ||
    env.nodeEnv !== 'development' ||
    new URL(env.databaseUrl).hostname !== 'localhost'
  ) {
    throw new Error('Use --real with a development key and a migrated local database.');
  }
  const fetchProvider = global.fetch;
  const counts = [];
  global.fetch = async (url, options) => {
    if (new URL(url).hostname !== 'api.heigit.org') return fetchProvider(url, options);
    if (counts.length >= 70) throw new Error('Campaign call limit reached.');
    const { alternative_routes: alternativeRoutes, coordinates } = JSON.parse(options.body);
    const call = {
      time: Date.now(),
      mode: alternativeRoutes ?? (coordinates.length === 3 ? 'via' : 'fastest')
    };
    counts.push(call);
    const response = await fetchProvider(url, options);
    call.status = response.status;
    call.latencyMs = Date.now() - call.time;
    if (response.ok) {
      const body = await response.clone().json();
      call.routes = body.features?.length;
    }
    return response;
  };
  const cases = [];
  for (const [index, [name, origin, destination]] of TRIPS.entries()) {
    const lastMinute = counts.filter(({ time }) => Date.now() - time < 60_000);
    if (lastMinute.length >= 23) await delay(61_000 - (Date.now() - lastMinute[0].time));
    const input = {
      origin: point(origin),
      destination: point(destination),
      date: '2026-07-15',
      time: '13:00',
      timeZone: 'Europe/Madrid',
      wind: WEATHER,
      weights: PREFERENCES[index % PREFERENCES.length],
      extraMinutes: MINUTES[index]
    };
    const comparison = { name, weights: input.weights, margin: input.extraMinutes, variants: [] };
    cases.push(comparison);
    const isolated = process.argv.find((argument) => /^--v[014]-only$/.test(argument));
    const variants = isolated
      ? [isolated.slice(2, 4).toUpperCase()]
      : ['V4', 'V0', 'V1', 'V2', 'V3', 'V4-warm'];
    for (const variant of variants) {
      try {
        comparison.variants.push(await compare(input, variant, counts));
      } catch (error) {
        comparison.variants.push({
          variant,
          error: error.status ?? error.original?.code ?? error.name
        });
      }
    }
    process.stderr.write(
      `Trayecto ${index + 1}/${TRIPS.length}, solicitudes acumuladas ${counts.length}\n`
    );
    if (counts.some(({ status }) => status === 401 || status === 403 || status === 429)) break;
  }
  process.stdout.write(
    `${JSON.stringify({ cases, calls: counts, rssBytes: process.memoryUsage().rss }, null, 2)}\n`
  );
}

main()
  .catch((error) => {
    process.stderr.write(`Could not run Directions campaign (${error.status ?? error.name}).\n`);
    process.exitCode = 1;
  })
  .finally(() => sequelize.close());
