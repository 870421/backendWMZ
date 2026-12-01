const { QueryTypes } = require('sequelize');
const { sequelize } = require('../config/database');
const { withStatementTimeout } = require('./statementTimeout');

async function findPromisingSegments(reference, candidates, radiusM, timeoutMs) {
  const geometries = JSON.stringify(candidates.map(({ geometry }) => geometry));
  return withStatementTimeout(timeoutMs, (transaction) =>
    sequelize.query(
      `WITH route AS (
        SELECT ST_Transform(ST_GeomFromGeoJSON(:reference), 25830) AS geom
      ), stations AS (
        SELECT ST_LineInterpolatePoint(geom, fraction) AS centre,
          ST_Azimuth(ST_LineInterpolatePoint(geom, fraction - 0.02),
            ST_LineInterpolatePoint(geom, fraction + 0.02)) AS heading
        FROM route CROSS JOIN unnest(
          ARRAY[0.14,0.23,0.32,0.41,0.5,0.59,0.68,0.77,0.86]::float8[]) AS fraction
      ), probes AS (
        SELECT ST_Transform(ST_Translate(centre,
            cos(heading) * :offset * side, -sin(heading) * :offset * side), 4326) AS point,
          centre
        FROM stations CROSS JOIN unnest(ARRAY[-1,1]) AS side
      ), known AS (
        SELECT ST_Collect(ST_Transform(ST_GeomFromGeoJSON(item), 25830)) AS geom
        FROM jsonb_array_elements(CAST(:geometries AS jsonb)) AS item
      ), shortlist AS (
        SELECT DISTINCT picked.id
        FROM probes CROSS JOIN LATERAL (
          SELECT s.id
          FROM street_segments s
          WHERE ST_DWithin(s.geom::geography, probes.point::geography, :radiusM)
            AND ST_DWithin(s.geom, probes.point, :radiusDegrees)
            AND ST_DWithin(ST_Transform(s.geom, 25830), probes.centre, :radiusM)
            AND NOT ST_DWithin(ST_Transform(s.geom, 25830), (SELECT geom FROM known), 16)
          ORDER BY s.geom <-> probes.point, s.id
          LIMIT 4
        ) picked
      )
      SELECT s.id AS "segmentId", ST_AsGeoJSON(s.geom)::jsonb AS geometry,
        ST_X(p.point) AS lng, ST_Y(p.point) AS lat,
        ST_Distance(ST_Transform(p.point, 25830), route.geom) AS "offsetM",
        loc.progress,
        v.green_ratio AS "greenRatio", o.openness
      FROM shortlist JOIN street_segments s ON s.id = shortlist.id
      CROSS JOIN route
      CROSS JOIN LATERAL (SELECT ST_LineInterpolatePoint(s.geom, 0.5) AS point) p
      CROSS JOIN LATERAL (SELECT ST_LineLocatePoint(route.geom, ST_Transform(p.point, 25830)) AS progress) loc
      LEFT JOIN segment_vegetation v ON v.segment_id = s.id
      LEFT JOIN segment_openness o ON o.segment_id = s.id
      WHERE loc.progress BETWEEN 0.12 AND 0.88
      ORDER BY "offsetM", s.id`,
      {
        replacements: {
          reference: JSON.stringify(reference.geometry),
          geometries,
          radiusM,
          offset: radiusM * 0.48,
          radiusDegrees: radiusM / 80_000
        },
        type: QueryTypes.SELECT,
        transaction
      }
    )
  );
}

module.exports = { findPromisingSegments };
