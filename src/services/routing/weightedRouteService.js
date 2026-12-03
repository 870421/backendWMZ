const {
  alternativesWeightFactor,
  parseExtraMinutes
} = require('../../domain/routes/routePreferences');
const {
  hasEnvironmentalWeight,
  hasShadeWeight,
  hasVegetationWeight,
  parseMaxDetour,
  parseWeights
} = require('../../domain/routes/routeWeights');
const {
  MAX_DURATION_FACTOR,
  MIN_IMPROVEMENT_PERCENTAGE_POINTS,
  selectWeightedRoute
} = require('../../domain/routes/weightedRouteSelection');
const {
  calculatePiecesWindExposure,
  parseRouteWind,
  routePieces,
  unavailableRouteWindExposure,
  windStretches
} = require('../../domain/wind/routeWindExposure');
const { DEFAULT_OPENNESS } = require('../../domain/wind/streetOpenness');
const { windIntensity } = require('../../domain/wind/windExposure');
const {
  getAlternativeWalkingRoutes
} = require('../../integrations/openRouteService/directionsClient');
const defaultOpenness = require('../../repositories/opennessRepository');
const { getWindAt } = require('../weather/momentWindService');
const { getWindForecast, getZaragozaWeather } = require('../weather/weatherService');
const { candidateSearchConfig } = require('../../config/candidateSearchConfig');
const { beforeDeadline } = require('../../utils/deadline');

// How far the street segment of each piece of a route is searched for its openness (ADR-028).
const OPENNESS_SEARCH_M = 10;
const { calculateFastestRoute } = require('./fastestRouteService');
const {
  evaluateRouteCandidates,
  prepareRouteEvaluation,
  evaluationTimeout
} = require('./routeCandidates');
const { opennessCache } = require('./routeMetricCache');
const { searchRouteCandidates } = require('./searchRouteCandidates');

/*
 * The wind of the request or, without one, the Open-Meteo wind of the moment of the route: the
 * current one for a route of now and the forecast for another hour of the next 16 days
 * (momentWindService). If Open-Meteo fails and wind does not weigh, the routes are still calculated
 * without their wind exposure.
 */
async function resolveWind(requested, weights, { when, ...sources }) {
  if (requested) return { ...requested, source: 'request', time: null };
  try {
    return await getWindAt(when, sources);
  } catch (error) {
    if (weights.wind > 0) throw error;
    return null;
  }
}

/*
 * Each route with its wind exposure. Every straight piece takes the openness of the nearest street
 * segment (PBI-8.3), all in one query; with calm wind the exposure is 0 anyway and it is skipped.
 */
async function withWindExposures(
  routes,
  wind,
  opennessRepository,
  evidence = null,
  known = new Map(),
  remainingMs = null
) {
  if (!wind) {
    return routes.map((route) => ({
      ...route,
      windExposure: unavailableRouteWindExposure('weather_unavailable')
    }));
  }
  const piecesByRoute = routes.map((route) => routePieces(route.geometry));
  const keyOf = ({ midpoint }) => midpoint.join(',');
  const shareOpenness = opennessRepository === defaultOpenness;
  if (windIntensity(wind.speedKmh) > 0) {
    const newPoints = new Map();
    piecesByRoute.flat().forEach((piece) => {
      const key = keyOf(piece);
      if (!known.has(key)) {
        const cached = shareOpenness ? opennessCache.get(key) : undefined;
        if (cached === undefined) newPoints.set(key, piece.midpoint);
        else known.set(key, cached);
      }
    });
    if (newPoints.size) {
      const deadline = remainingMs ? [evaluationTimeout(remainingMs)] : [];
      const values = await opennessRepository.findOpennessNearPoints(
        [...newPoints.values()],
        OPENNESS_SEARCH_M,
        ...deadline
      );
      [...newPoints.keys()].forEach((key, index) => {
        const value = values[index] ?? DEFAULT_OPENNESS;
        known.set(key, value);
        if (shareOpenness) opennessCache.set(key, value);
      });
    }
  }
  return routes.map((route, index) => {
    const pieces = piecesByRoute[index].map((piece) => ({
      ...piece,
      openness: known.get(keyOf(piece))
    }));
    // The wind of each piece is kept for the explanation of the route (PBI-19).
    if (evidence && Number.isInteger(route.routeIndex))
      evidence.windPieces.set(route.routeIndex, pieces);
    return {
      ...route,
      windExposure: calculatePiecesWindExposure(pieces, wind),
      // The wind of each stretch, to paint the route by wind on the map.
      windStretches: windStretches(pieces, wind)
    };
  });
}

/*
 * How much longer than the fastest route the chosen one may be. Since PBI-18 it is `extraMinutes`
 * over the fastest route (ADR-036). The provisional "Según el tiempo" (the recommended route of
 * PBI-9.1, until PBI-21) still sends `maxDetourPercentage`, the 25 % of ADR-023: the alternatives are
 * asked and chosen exactly as before.
 */
function extraTimeLimit(input) {
  if (input?.maxDetourPercentage !== undefined && input?.extraMinutes === undefined) {
    const maxDurationFactor = 1 + parseMaxDetour(input.maxDetourPercentage) / 100;
    return {
      strategy: { maximumDurationFactor: maxDurationFactor },
      weightFactor: Math.max(MAX_DURATION_FACTOR, maxDurationFactor),
      selection: { maxDurationFactor }
    };
  }
  const extraMinutes = parseExtraMinutes(input?.extraMinutes);
  return {
    strategy: { maximumExtraMinutes: extraMinutes },
    weightFactor: alternativesWeightFactor(extraMinutes),
    selection: { maxExtraSeconds: extraMinutes * 60 }
  };
}

/**
 * The fastest route and, if one of the ORS alternatives suits the weights better and takes at most
 * `extraMinutes` more, that one (ADR-023, wind in ADR-025, minutes in ADR-036). With every weight at 0
 * only time matters: no alternatives or shadows are calculated; with only wind, no shadows.
 */
async function calculateWeightedRouteComparison(
  input,
  {
    fastestRouteCalculator = calculateFastestRoute,
    alternativesProvider,
    candidateSearch = searchRouteCandidates,
    weather = getZaragozaWeather,
    windForecast = getWindForecast,
    clock = Date.now,
    opennessRepository = defaultOpenness,
    // Optional: filled with what was measured (wind, wind of each piece, shade of each segment) so the
    // explanation of the route can reuse it (PBI-19). Not part of the result.
    evidence = null,
    ...dependencies
  } = {}
) {
  const weights = parseWeights(input?.weights);
  const limit = extraTimeLimit(input);
  const requestedWind = parseRouteWind(input?.wind);
  const strategy = {
    ...limit.strategy,
    minimumImprovementPercentagePoints: MIN_IMPROVEMENT_PERCENTAGE_POINTS
  };
  const useSearch = !alternativesProvider && limit.selection.maxExtraSeconds !== undefined;
  const timed =
    useSearch && hasEnvironmentalWeight(weights) && candidateSearch === searchRouteCandidates;
  const deadline = timed ? Date.now() + candidateSearchConfig.latencyMs : undefined;
  const weatherDeadline = Math.min(deadline ?? Infinity, Date.now() + 1500);
  const windSources = {
    weather,
    forecast: windForecast,
    when: { date: input?.date, time: input?.time, timeZone: input?.timeZone },
    now: clock
  };
  const wind = await (timed
    ? beforeDeadline(
        () => resolveWind(requestedWind, weights, windSources),
        () => weatherDeadline - Date.now()
      ).catch((error) => {
        if (error.status === 504) return null;
        throw error;
      })
    : resolveWind(requestedWind, weights, windSources));
  if (evidence) {
    Object.assign(evidence, {
      wind,
      windPieces: new Map(),
      ...(deadline === undefined ? {} : { deadline })
    });
  }

  if (!hasEnvironmentalWeight(weights)) {
    const fastest = await fastestRouteCalculator(input);
    return {
      status: 'fastest_only',
      weights,
      wind,
      fastest: (await withWindExposures([fastest], wind, opennessRepository))[0],
      selected: null,
      additionalDurationSeconds: null,
      shadeChangePercentagePoints: null,
      windChangePoints: null,
      greenChangePercentagePoints: null,
      candidatesEvaluated: 1,
      strategy
    };
  }

  const { weightFactor } = limit;
  const evaluationOptions = {
    includeShade: hasShadeWeight(weights),
    // The green percentage is also shown when shade or sun weigh: their segments are already known.
    includeVegetation: hasVegetationWeight(weights) || hasShadeWeight(weights),
    evidence,
    ...dependencies
  };
  let evaluation;
  if (useSearch) {
    const evaluator = prepareRouteEvaluation(input, evaluationOptions);
    const openness = new Map();
    evaluation = await candidateSearch({
      evaluator,
      weights,
      wind,
      weightFactor,
      maxExtraSeconds: limit.selection.maxExtraSeconds,
      ...(deadline === undefined ? {} : { deadline }),
      evaluate: async (candidates, remainingMs) =>
        withWindExposures(
          await evaluator.evaluate(candidates, remainingMs),
          wind,
          opennessRepository,
          evidence,
          openness,
          remainingMs
        )
    });
  } else {
    evaluation = await evaluateRouteCandidates(input, {
      ...evaluationOptions,
      routesProvider: (points) =>
        (alternativesProvider ?? getAlternativeWalkingRoutes)(points, { weightFactor })
    });
    evaluation.routes = await withWindExposures(
      evaluation.routes,
      wind,
      opennessRepository,
      evidence
    );
  }
  const { routes, exposureStatus, reference, search, referenceRoute } = evaluation;
  const selection = selectWeightedRoute(routes, weights, { ...limit.selection, referenceRoute });
  const status = exposureStatus || selection.status;
  const isSelected = status === 'selected';

  return {
    status,
    reference,
    weights,
    wind,
    fastest: selection.fastest,
    selected: isSelected ? selection.selected : null,
    additionalDurationSeconds: isSelected ? selection.additionalDurationSeconds : null,
    shadeChangePercentagePoints: isSelected ? selection.shadeChangePercentagePoints : null,
    windChangePoints: isSelected ? selection.windChangePoints : null,
    greenChangePercentagePoints: isSelected ? selection.greenChangePercentagePoints : null,
    betterAlternativeExtraSeconds: selection.betterAlternativeExtraSeconds ?? null,
    candidatesEvaluated: search?.evaluated ?? routes.length,
    strategy,
    ...(search ? { candidateSearch: search } : {})
  };
}

module.exports = { calculateWeightedRouteComparison };
