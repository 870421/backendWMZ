const { importConfig } = require('../../config/importConfig');
const { shadowConfig } = require('../../config/shadowConfig');
const {
  calculateRouteExposure,
  unavailableRouteExposure
} = require('../../domain/routes/routeExposure');
const { validateShadedRouteRequest } = require('../../domain/routes/routeRequest');
const {
  calculateRouteVegetation,
  unavailableRouteVegetation
} = require('../../domain/routes/routeVegetation');
const { calculateSolarPosition } = require('../../domain/solar/solarPosition');
const {
  getAlternativeWalkingRoutes
} = require('../../integrations/openRouteService/directionsClient');
const defaultRouteSegmentRepository = require('../../repositories/routeSegmentRepository');
const defaultVegetationRepository = require('../../repositories/vegetationRepository');
const { calculateSegmentExposures } = require('../shadow/exposureService');
const { coverageCache, greenCache, shadeCache } = require('./routeMetricCache');

function referenceFromSolarPosition(position) {
  return {
    instant: position.instant,
    localDateTime: position.localDateTime,
    timeZone: position.timeZone,
    latitude: position.latitude,
    longitude: position.longitude
  };
}

function evaluationTimeout(remainingMs) {
  const ms = remainingMs();
  if (ms < 50)
    throw Object.assign(new Error('Candidate evaluation deadline reached.'), { status: 504 });
  return Math.min(ms, shadowConfig.queryTimeoutMs);
}

/**
 * The ORS candidates between two points, each with its sun/shade exposure at the given local date
 * and time (PBI-5.3) and, with includeVegetation, its green percentage (PBI-10 phase B, ADR-031).
 * Shared by the Shaded Route and the weighted routes. Without includeShade no shadows are
 * calculated (a wind-only route, ADR-025); without either, not even the segments of the routes.
 */
function prepareRouteEvaluation(
  input,
  {
    routeSegmentRepository = defaultRouteSegmentRepository,
    exposureCalculator = calculateSegmentExposures,
    solarCalculator = calculateSolarPosition,
    vegetationRepository = defaultVegetationRepository,
    includeShade = true,
    includeVegetation = false,
    // Filled with what was measured, for the explanation of the route (PBI-19): not part of the result.
    evidence = null
  } = {}
) {
  const timeZone = validateShadedRouteRequest(input, importConfig.zaragozaBbox);
  const solarInput = {
    date: input.date,
    time: input.time,
    timeZone,
    latitude: input.origin.lat,
    longitude: input.origin.lng
  };
  // Validate and retain the reference before spending quota on ORS. The exposure service reuses
  // the same PBI-5.1 contract when it invokes PBI-5.2 for the mapped street segments.
  const solarPosition = solarCalculator(solarInput);
  const points = {
    origin: { lat: input.origin.lat, lng: input.origin.lng },
    destination: { lat: input.destination.lat, lng: input.destination.lng }
  };
  const exposuresBySegmentId = new Map();
  const greenRatios = new Map();
  // The green of each segment, for the green streets of «Por parques» (PBI-19).
  if (evidence && includeVegetation) Object.assign(evidence, { greenRatios });
  let reference = referenceFromSolarPosition(solarPosition);
  let exposureStatus = null;
  let nextIndex = 0;

  const shareCoverage = routeSegmentRepository === defaultRouteSegmentRepository;
  const shareGreen = vegetationRepository === defaultVegetationRepository;
  const shareShade = exposureCalculator === calculateSegmentExposures;
  const shadeKey = (id) =>
    `${solarPosition.instant}:${points.origin.lat},${points.origin.lng}:${id}`;

  async function segmentExposures(segmentIds, remainingMs) {
    if (!includeShade) return exposuresBySegmentId;
    const needed = segmentIds.filter((id) => {
      if (exposuresBySegmentId.has(id)) return false;
      const cached = shareShade ? shadeCache.get(shadeKey(id)) : undefined;
      if (cached === undefined) return true;
      exposuresBySegmentId.set(id, cached);
      return false;
    });
    if (includeShade && needed.length && !exposureStatus) {
      const result = await exposureCalculator({
        segmentIds: needed,
        ...solarInput,
        ...(shareShade ? { includeDataQuality: false } : {}),
        ...(remainingMs ? { timeoutMs: evaluationTimeout(remainingMs) } : {})
      });
      if (result.reference) reference = result.reference;
      if (result.status !== 'calculated') exposureStatus = result.status;
      needed.forEach((id) => exposuresBySegmentId.set(id, null));
      (result.segments ?? []).forEach((value) =>
        exposuresBySegmentId.set(Number(value.segmentId), value)
      );
      if (shareShade && result.status === 'calculated') {
        needed.forEach((id) => shadeCache.set(shadeKey(id), exposuresBySegmentId.get(id)));
      }
    }
    if (evidence && !exposureStatus) {
      Object.assign(evidence, { segmentExposures: exposuresBySegmentId });
    }
    return exposuresBySegmentId;
  }

  async function evaluate(candidates, remainingMs) {
    const indexed = candidates.map((route) => {
      const routeIndex = nextIndex;
      nextIndex += 1;
      return { ...route, routeIndex };
    });
    const coverage = new Map(indexed.map(({ routeIndex }) => [routeIndex, []]));
    if (includeShade || includeVegetation) {
      const keys = new Map();
      const missing = indexed.filter((route) => {
        if (!shareCoverage) return true;
        const key = JSON.stringify(route.geometry.coordinates);
        keys.set(route.routeIndex, key);
        const cached = coverageCache.get(key);
        if (!cached) return true;
        coverage.set(route.routeIndex, cached);
        return false;
      });
      const deadline = remainingMs ? [evaluationTimeout(remainingMs)] : [];
      const rows = missing.length
        ? await routeSegmentRepository.findSegmentsForRoutes(missing, ...deadline)
        : [];
      rows.forEach((row) => coverage.get(Number(row.routeIndex))?.push(row));
      if (shareCoverage)
        missing.forEach(({ routeIndex }) => {
          const key = keys.get(routeIndex);
          const measured = coverage.get(routeIndex);
          if (key.length <= 60_000 && measured.length <= 500) coverageCache.set(key, measured);
        });
    }
    const segmentIds = [
      ...new Set([...coverage.values()].flat().map(({ segmentId }) => Number(segmentId)))
    ];
    await segmentExposures(segmentIds, remainingMs);
    if (includeVegetation) {
      const missing = segmentIds.filter((id) => {
        if (greenRatios.has(id)) return false;
        const cached = shareGreen ? greenCache.get(id) : undefined;
        if (cached === undefined) return true;
        greenRatios.set(id, cached);
        return false;
      });
      if (missing.length || !segmentIds.length) {
        const deadline = remainingMs ? [evaluationTimeout(remainingMs)] : [];
        const ratios = await vegetationRepository.findGreenRatios(missing, ...deadline);
        missing.forEach((id) => {
          const ratio = ratios.get(id) ?? null;
          greenRatios.set(id, ratio);
          if (shareGreen) greenCache.set(id, ratio);
        });
      }
    }
    return indexed.map((route) => ({
      ...route,
      exposure: includeShade
        ? calculateRouteExposure(route, coverage.get(route.routeIndex), exposuresBySegmentId)
        : unavailableRouteExposure('not_requested'),
      vegetation: includeVegetation
        ? calculateRouteVegetation(route, coverage.get(route.routeIndex), greenRatios)
        : unavailableRouteVegetation('not_requested')
    }));
  }

  return {
    points,
    evaluate,
    segmentExposures,
    result: () => ({ reference, exposureStatus })
  };
}

async function evaluateRouteCandidates(
  input,
  { routesProvider = getAlternativeWalkingRoutes, ...options } = {}
) {
  const evaluator = prepareRouteEvaluation(input, options);
  const routes = await evaluator.evaluate(await routesProvider(evaluator.points));
  return { routes, ...evaluator.result() };
}

module.exports = { evaluateRouteCandidates, prepareRouteEvaluation, evaluationTimeout };
