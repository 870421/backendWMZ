const { importConfig } = require('../../config/importConfig');
const { isInsideBbox } = require('../../domain/geo/geometryValidation');
const {
  exposurePenalty,
  hasRequiredExposure
} = require('../../domain/routes/weightedRouteSelection');
const { routePieces, calculatePiecesWindExposure } = require('../../domain/wind/routeWindExposure');
const { DEFAULT_OPENNESS } = require('../../domain/wind/streetOpenness');
const { findPromisingSegments } = require('../../repositories/routeWaypointRepository');

function metresBetween(left, right) {
  return Math.hypot((left.lng - right.lng) * 83_100, (left.lat - right.lat) * 111_195);
}

function segmentWind(row, points, wind) {
  if (!wind) return null;
  const { coordinates } = row.geometry;
  const from = coordinates[0];
  const to = coordinates[coordinates.length - 1];
  const forward =
    (to[0] - from[0]) * (points.destination.lng - points.origin.lng) +
    (to[1] - from[1]) * (points.destination.lat - points.origin.lat);
  const geometry =
    forward >= 0 ? row.geometry : { ...row.geometry, coordinates: [...coordinates].reverse() };
  return calculatePiecesWindExposure(
    routePieces(geometry).map((piece) => ({
      ...piece,
      openness: row.openness ?? DEFAULT_OPENNESS
    })),
    wind
  );
}

function score(row, exposures, weights, points, wind) {
  const shade = exposures.get(row.segmentId)?.shadeRatio;
  const route = {
    exposure: Number.isFinite(shade)
      ? { status: 'available', shadePercentage: shade * 100, sunPercentage: (1 - shade) * 100 }
      : null,
    windExposure: weights.wind > 0 ? segmentWind(row, points, wind) : null,
    vegetation:
      row.greenRatio == null ? null : { status: 'available', greenPercentage: row.greenRatio * 100 }
  };
  return hasRequiredExposure(route, weights) ? exposurePenalty(route, weights) : Infinity;
}

async function findRouteWaypoints({
  reference,
  candidates,
  evaluator,
  weights,
  wind,
  extraSeconds,
  limit,
  remainingMs,
  findSegments = findPromisingSegments
}) {
  const radiusM = Math.min(280, Math.max(50, extraSeconds * 0.65));
  const { points } = evaluator;
  const straightM = metresBetween(points.origin, points.destination);
  if (straightM < 250 || extraSeconds < 120 || remainingMs() < 600) return [];
  const rows = await findSegments(reference, candidates, radiusM, Math.min(1000, remainingMs()));
  const shortlist = rows
    .filter(
      (row) =>
        isInsideBbox([row.lng, row.lat], importConfig.zaragozaBbox) &&
        metresBetween(points.origin, row) > 60 &&
        metresBetween(points.destination, row) > 60 &&
        metresBetween(points.origin, row) + metresBetween(row, points.destination) <=
          reference.distance + extraSeconds * 1.4
    )
    .slice(0, 14);
  if (!shortlist.length || remainingMs() < 900) return [];
  const exposures = await evaluator.segmentExposures(
    shortlist.map(({ segmentId }) => segmentId),
    remainingMs
  );
  const ordered = shortlist
    .map((row) => ({ ...row, penalty: score(row, exposures, weights, points, wind) }))
    .filter(({ penalty }) => Number.isFinite(penalty))
    .sort((a, b) => a.penalty - b.penalty || a.offsetM - b.offsetM || a.segmentId - b.segmentId);
  const waypoints = [];
  ordered.forEach(({ lat, lng }) => {
    if (
      waypoints.length < limit &&
      waypoints.every((point) => metresBetween(point, { lat, lng }) >= 130)
    ) {
      waypoints.push({ lat, lng });
    }
  });
  return waypoints;
}

module.exports = { findRouteWaypoints };
