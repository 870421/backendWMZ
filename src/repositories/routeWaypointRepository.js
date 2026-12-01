const { QueryTypes } = require('sequelize');
const { sequelize } = require('../config/database');
const { withStatementTimeout } = require('./statementTimeout');

async function findPromisingSegments(reference, candidates, radiusM, timeoutMs) {
  const geometries = JSON.stringify(candidates.map(({ geometry }) => geometry));
  return withStatementTimeout(timeoutMs, (transaction) =>
    sequelize.query(
      `WITH route AS (
        SELECT ST_Transform(ST_GeomFromGeoJSON(:reference), 25830) AS geom
      ), probes AS (
        SELECT ST_Transform(ST_LineInterpolatePoint(route.geom, fraction), 4326) AS point
        FROM route CROSS JOIN unnest(ARRAY[0.2,0.3,0.4,0.5,0.6,0.7,0.8]::float8[]) AS fraction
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
            AND NOT ST_DWithin(ST_Transform(s.geom, 25830), (SELECT geom FROM known), 16)
          ORDER BY s.geom <-> probes.point, s.id
          LIMIT 6
        ) picked
      )
      SELECT s.id AS "segmentId", ST_AsGeoJSON(s.geom)::jsonb AS geometry,
        ST_X(p.point) AS lng, ST_Y(p.point) AS lat,
        ST_Distance(ST_Transform(p.point, 25830), route.geom) AS "offsetM",
        v.green_ratio AS "greenRatio", o.openness
      FROM shortlist JOIN street_segments s ON s.id = shortlist.id
      CROSS JOIN route
      CROSS JOIN LATERAL (SELECT ST_LineInterpolatePoint(s.geom, 0.5) AS point) p
      LEFT JOIN segment_vegetation v ON v.segment_id = s.id
      LEFT JOIN segment_openness o ON o.segment_id = s.id
      WHERE ST_LineLocatePoint(route.geom, ST_Transform(p.point, 25830)) BETWEEN 0.18 AND 0.82
      ORDER BY "offsetM", s.id`,
      {
        replacements: {
          reference: JSON.stringify(reference.geometry),
          geometries,
          radiusM,
          radiusDegrees: radiusM / 80_000
        },
        type: QueryTypes.SELECT,
        transaction
      }
    )
  );
}

module.exports = { findPromisingSegments };
