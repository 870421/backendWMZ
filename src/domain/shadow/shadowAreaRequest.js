const { importConfig } = require('../../config/importConfig');
const { isInsideBbox } = require('../geo/geometryValidation');
const { httpError } = require('../../utils/httpError');

// Largest side of the area of the 3D view. It keeps the query and the answer small (1 GB VM).
const MAX_SIDE_M = 1200;
const METRES_PER_DEGREE_LAT = 111_195;
const METRES_PER_DEGREE_LNG = 83_100; // at the latitude of Zaragoza
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^\d{2}:\d{2}$/;

function invalid(field, message) {
  return httpError(400, 'Parámetros no válidos.', { [field]: message });
}

function parseNumber(field, value) {
  if (typeof value !== 'string' || value.trim() === '' || !Number.isFinite(Number(value))) {
    throw invalid(field, 'Debe ser un número.');
  }
  return Number(value);
}

/** Validates the area (west, south, east, north), the date and the time of the 3D view. */
function parseShadowAreaRequest(query = {}) {
  const bbox = {
    west: parseNumber('west', query.west),
    south: parseNumber('south', query.south),
    east: parseNumber('east', query.east),
    north: parseNumber('north', query.north)
  };
  if (bbox.west >= bbox.east) throw invalid('east', 'Debe ser mayor que west.');
  if (bbox.south >= bbox.north) throw invalid('north', 'Debe ser mayor que south.');
  const widthM = (bbox.east - bbox.west) * METRES_PER_DEGREE_LNG;
  const heightM = (bbox.north - bbox.south) * METRES_PER_DEGREE_LAT;
  if (widthM > MAX_SIDE_M || heightM > MAX_SIDE_M) {
    throw httpError(400, `La zona no puede medir más de ${MAX_SIDE_M} m de lado.`, {
      bbox: 'Zona demasiado grande.'
    });
  }
  const corners = [
    [bbox.west, bbox.south],
    [bbox.east, bbox.north]
  ];
  if (!corners.every((corner) => isInsideBbox(corner, importConfig.zaragozaBbox))) {
    throw httpError(400, 'La zona debe estar dentro del municipio de Zaragoza.', {
      bbox: 'Fuera de Zaragoza.'
    });
  }
  if (typeof query.date !== 'string' || !DATE_PATTERN.test(query.date)) {
    throw invalid('date', 'Debe tener el formato AAAA-MM-DD.');
  }
  if (typeof query.time !== 'string' || !TIME_PATTERN.test(query.time)) {
    throw invalid('time', 'Debe tener el formato HH:MM.');
  }
  return { bbox, date: query.date, time: query.time };
}

module.exports = { MAX_SIDE_M, parseShadowAreaRequest };
