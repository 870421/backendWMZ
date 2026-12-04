const { calculateRouteExposure } = require('../../domain/routes/routeExposure');
const { calculateRouteVegetation } = require('../../domain/routes/routeVegetation');
const {
  explainParks,
  explainSunShade,
  explainWind,
  suggestChange
} = require('../../domain/routes/routeExplanation');
const defaultGreenAreaRepository = require('../../repositories/greenAreaRepository');
const defaultRouteSegmentRepository = require('../../repositories/routeSegmentRepository');
const defaultVegetationRepository = require('../../repositories/vegetationRepository');
const { logger } = require('../../utils/logger');
const { beforeDeadline } = require('../../utils/deadline');
const { evaluationTimeout } = require('./routeCandidates');

const unavailable = (reason) => ({ status: 'unavailable', reason });

/*
 * The explanation has its own short time after the search of the route, which may have used its 10 s
 * (#224): without it the streets were left out just when the search took longest. Past it, each part
 * that is not ready is left out and the frontend says it in general words, as before.
 */
const EXPLANATION_LATENCY_MS = 3000;

// The geometry of one step: the coordinates between its way points.
function stepGeometry(route, step) {
  const [start, end] = step.wayPoints;
  const coordinates = route.geometry.coordinates.slice(start, end + 1);
  return coordinates.length >= 2 ? { type: 'LineString', coordinates } : null;
}

/*
 * The street segments under each named step of the two routes, matched with the same query as the
 * routes: [{ step, rows }] per route. The shade and the green of each step come from them.
 */
async function stepCoverage(routes, routeSegmentRepository, remaining) {
  const steps = [];
  routes.forEach((route, routeNumber) => {
    (route.steps ?? []).forEach((step) => {
      const geometry = step.name && step.distance > 0 ? stepGeometry(route, step) : null;
      if (geometry) steps.push({ routeNumber, step, geometry, routeIndex: steps.length });
    });
  });
  const byRoute = routes.map(() => []);
  if (!steps.length) return byRoute;
  const coverage = await routeSegmentRepository.findSegmentsForRoutes(
    steps.map(({ routeIndex, geometry }) => ({ routeIndex, geometry })),
    ...(remaining ? [evaluationTimeout(remaining)] : [])
  );
  steps.forEach(({ routeNumber, step, routeIndex }) => {
    const rows = coverage.filter((row) => Number(row.routeIndex) === routeIndex);
    byRoute[routeNumber].push({ step, rows });
  });
  return byRoute;
}

/*
 * The shade percentage of each named step, from the segment exposures the route calculation already
 * projected (PBI-5.3): no shadow is calculated again.
 */
function stepShades(coverageByRoute, segmentExposures) {
  return coverageByRoute.map((steps) => {
    const shades = new Map();
    steps.forEach(({ step, rows }) => {
      const exposure = calculateRouteExposure({ distance: step.distance }, rows, segmentExposures);
      if (exposure.status === 'available') shades.set(step, exposure.shadePercentage);
    });
    return shades;
  });
}

/*
 * The green percentage of each named step (PBI-10 phase B), from the green_ratio the route
 * calculation already read; only the segments it did not read are queried.
 */
async function stepGreens(coverageByRoute, known, vegetationRepository, remaining) {
  const greenRatios = new Map(known ?? []);
  const missing = [
    ...new Set(
      coverageByRoute.flat().flatMap(({ rows }) => rows.map((row) => Number(row.segmentId)))
    )
  ].filter((id) => !greenRatios.has(id));
  if (missing.length) {
    const ratios = await vegetationRepository.findGreenRatios(
      missing,
      ...(remaining ? [evaluationTimeout(remaining)] : [])
    );
    missing.forEach((id) => greenRatios.set(id, ratios.get(id) ?? null));
  }
  return coverageByRoute.map((steps) => {
    const greens = new Map();
    steps.forEach(({ step, rows }) => {
      const vegetation = calculateRouteVegetation({ distance: step.distance }, rows, greenRatios);
      if (vegetation.status === 'available') greens.set(step, vegetation.greenPercentage);
    });
    return greens;
  });
}

// One part of the explanation; if its data cannot be read it is left out, never the route.
async function safely(part, compute, remaining) {
  try {
    return await (remaining ? beforeDeadline(compute, remaining) : compute());
  } catch (error) {
    if (error.status === 504) return unavailable('route_deadline');
    logger.warn(`Route explanation without ${part}: ${error.message}`);
    return unavailable('error');
  }
}

/**
 * Why the route of the answers suits them better than the fastest one, in streets, parks and minutes
 * (PBI-19, ADR-038), or, without a better route, a concrete change to try. It reuses what the route
 * calculation measured (`evidence`: the wind of each piece, the shade and the green of each segment)
 * and the ORS steps; the parks and the segments of each step need a query of their own. With a timed
 * search (evidence.deadline) it has EXPLANATION_LATENCY_MS of its own after it.
 *
 * @param {object} comparison as returned by the weighted comparison.
 * @param {object} preferences the answers and minutes of PBI-18.
 * @param {object} evidence filled by the weighted comparison.
 */
async function explainComparison(
  comparison,
  preferences,
  evidence = {},
  {
    routeSegmentRepository = defaultRouteSegmentRepository,
    greenAreaRepository = defaultGreenAreaRepository,
    vegetationRepository = defaultVegetationRepository,
    latencyMs = EXPLANATION_LATENCY_MS,
    now = Date.now
  } = {}
) {
  const { status, fastest, selected } = comparison;
  // Its own time from now, not what the search left.
  const end = evidence.deadline === undefined ? null : now() + latencyMs;
  const remaining = end === null ? null : () => end - now();
  if (status !== 'selected' || !selected) {
    return {
      status,
      suggestion: suggestChange({
        status,
        preferences,
        betterAlternativeExtraSeconds: comparison.betterAlternativeExtraSeconds
      })
    };
  }

  const time = {
    durationSeconds: selected.duration,
    fastestDurationSeconds: fastest.duration,
    extraSeconds:
      comparison.additionalDurationSeconds ?? Math.max(0, selected.duration - fastest.duration)
  };

  // The segments of the steps, once for the shade and the green.
  let coveragePromise = null;
  const coverage = () => {
    coveragePromise ??= stepCoverage([fastest, selected], routeSegmentRepository, remaining);
    return coveragePromise;
  };

  const wind = preferences.avoidWind
    ? explainWind({
        fastest,
        selected,
        fastestPieces: evidence.windPieces?.get(fastest.routeIndex) ?? [],
        selectedPieces: evidence.windPieces?.get(selected.routeIndex) ?? [],
        wind: evidence.wind
      })
    : unavailable('not_requested');

  const sunShadePromise =
    preferences.sunShade === 'any'
      ? unavailable('not_requested')
      : safely(
          'shade',
          async () => {
            if (!evidence.segmentExposures) return unavailable('no_shade_data');
            const [fastestStepShade, selectedStepShade] = stepShades(
              await coverage(),
              evidence.segmentExposures
            );
            return explainSunShade({
              kind: preferences.sunShade,
              fastest,
              selected,
              fastestStepShade,
              selectedStepShade
            });
          },
          remaining
        );

  const parksPromise = preferences.preferParks
    ? safely(
        'parks',
        async () => {
          const [areas, greens] = await Promise.all([
            greenAreaRepository.findAlongRoute(
              selected.geometry,
              ...(remaining ? [undefined, evaluationTimeout(remaining)] : [])
            ),
            // Without the green of the steps, the parks are still named.
            coverage()
              .then((byRoute) =>
                stepGreens(byRoute, evidence.greenRatios, vegetationRepository, remaining)
              )
              .catch((error) => {
                logger.warn(`Route explanation without green streets: ${error.message}`);
                return null;
              })
          ]);
          return explainParks(areas, { fastest, selected, selectedStepGreen: greens?.[1] });
        },
        remaining
      )
    : unavailable('not_requested');

  const [sunShade, parks] = await Promise.all([sunShadePromise, parksPromise]);
  return { status, time, wind, sunShade, parks, suggestion: null };
}

module.exports = { EXPLANATION_LATENCY_MS, explainComparison, stepGeometry };
