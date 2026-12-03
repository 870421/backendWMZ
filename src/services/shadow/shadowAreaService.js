const { shadowConfig } = require('../../config/shadowConfig');
const { parseShadowAreaRequest } = require('../../domain/shadow/shadowAreaRequest');
const { shadowFactors } = require('../../domain/shadow/shadowProjection');
const { calculateSolarPosition } = require('../../domain/solar/solarPosition');
const defaultRepository = require('../../repositories/shadowAreaRepository');
const { getWindAt } = require('../weather/momentWindService');
const { httpError } = require('../../utils/httpError');

// Height used to look for elements outside the area whose shadow can reach it. Taller buildings
// are rare in Zaragoza; with the minimum sun elevation (10°) the reach is at most about 400 m.
const SEARCH_HEIGHT_M = 70;
const MAX_REACH_M = 400;

/**
 * Buildings, trees, ground shadow and wind of a small area at a date and time (3D view). With the sun
 * below config.minSunElevationDeg no shadow is projected, as in the routes (ADR-015).
 */
async function getShadowArea(
  query,
  {
    repository = defaultRepository,
    solarCalculator = calculateSolarPosition,
    windAt = getWindAt,
    config = shadowConfig
  } = {}
) {
  const { bbox, date, time } = parseShadowAreaRequest(query);
  let solarPosition;
  try {
    solarPosition = solarCalculator({
      date,
      time,
      latitude: (bbox.south + bbox.north) / 2,
      longitude: (bbox.west + bbox.east) / 2
    });
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) {
      throw httpError(400, 'La fecha o la hora no son válidas.', { time: 'Hora no válida.' });
    }
    throw error;
  }
  const factors = shadowFactors(solarPosition);
  let status = 'calculated';
  if (!factors) status = 'sun_below_horizon';
  else if (solarPosition.elevationDegrees < config.minSunElevationDeg) status = 'sun_too_low';
  const withShadows = status === 'calculated';

  // The wind of that moment, as the routes use it; without Open-Meteo the view still has shadows.
  const [area, wind] = await Promise.all([
    repository.findShadowArea({
      bbox,
      withShadows,
      reachM: withShadows ? Math.min(MAX_REACH_M, SEARCH_HEIGHT_M * factors.lengthPerHeight) : 0,
      eastPerHeight: withShadows ? factors.eastPerHeight : 0,
      northPerHeight: withShadows ? factors.northPerHeight : 0,
      timeoutMs: config.queryTimeoutMs
    }),
    windAt({ date, time }).catch(() => null)
  ]);

  return {
    status,
    date,
    time,
    bbox,
    solarPosition: {
      azimuthDegrees: solarPosition.azimuthDegrees,
      elevationDegrees: solarPosition.elevationDegrees
    },
    buildings: area?.buildings ?? [],
    trees: area?.trees ?? [],
    shadow: withShadows ? (area?.shadow ?? null) : null,
    wind
  };
}

module.exports = { getShadowArea };
