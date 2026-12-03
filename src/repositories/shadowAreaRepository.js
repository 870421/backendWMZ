const { QueryTypes } = require('sequelize');

const { sequelize } = require('../config/database');
const { withStatementTimeout } = require('./statementTimeout');

/*
 * Buildings, trees and the ground shadow of one small area, for the 3D view. The shadow of each
 * element is the same convex hull of the footprint (or crown) and its translated copy that the
 * route calculation uses (shadowRepository, ADR-016), so the view shows what the routes measure.
 * Coordinates are rounded to about 1 m and footprints simplified by 0.5 m: enough for the view.
 * Elements up to reachM outside the area are included because their shadow can fall inside it.
 */
async function findShadowArea({
  bbox,
  reachM,
  withShadows,
  eastPerHeight = 0,
  northPerHeight = 0,
  timeoutMs
}) {
  const [row] = await withStatementTimeout(timeoutMs, (transaction) =>
    sequelize.query(
      `WITH box AS (
         SELECT ST_MakeEnvelope(:west, :south, :east, :north, 4326) AS g
       ), box_m AS (
         SELECT ST_Transform(g, 25830) AS g FROM box
       ), search AS (
         SELECT ST_Transform(ST_Expand(g, :reachM), 4326) AS g FROM box_m
       ), b AS MATERIALIZED (
         SELECT bu.id, bu.height_m, bu.geom, ST_Transform(bu.geom, 25830) AS gm
         FROM buildings bu, search
         WHERE bu.geom && search.g AND bu.height_m > 0
           AND ST_IsValid(bu.geom) AND NOT ST_IsEmpty(bu.geom)
       ), t AS MATERIALIZED (
         SELECT tr.id, tr.height_m, tr.crown_diameter_m, tr.geom,
           ST_Buffer(ST_Transform(tr.geom, 25830), tr.crown_diameter_m / 2, 'quad_segs=4') AS cm
         FROM trees tr, search
         WHERE tr.geom && search.g AND tr.height_m > 0 AND tr.crown_diameter_m > 0
           AND ST_IsValid(tr.geom) AND NOT ST_IsEmpty(tr.geom)
       ), shadow AS (
         -- Each part of a building on its own: some cadastral buildings are many small parts far
         -- apart (the kiosks of a park), and the hull of all of them covered the whole park.
         SELECT ST_ConvexHull(ST_Collect(part.geom,
           ST_Translate(part.geom, :eastPerHeight * height_m, :northPerHeight * height_m))) AS g
         FROM b, ST_Dump(b.gm) AS part WHERE :withShadows
         UNION ALL
         SELECT ST_ConvexHull(ST_Collect(cm,
           ST_Translate(cm, :eastPerHeight * height_m, :northPerHeight * height_m)))
         FROM t WHERE :withShadows
       )
       SELECT
         (SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', b.id,
             'heightM', round(b.height_m::numeric, 1),
             'geometry', ST_AsGeoJSON(ST_SimplifyPreserveTopology(b.geom, 0.000005), 5)::jsonb)),
             '[]'::jsonb)
          FROM b, box WHERE b.geom && box.g) AS buildings,
         (SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', t.id,
             'heightM', round(t.height_m::numeric, 1),
             'crownDiameterM', round(t.crown_diameter_m::numeric, 1),
             'lng', round(ST_X(t.geom)::numeric, 6),
             'lat', round(ST_Y(t.geom)::numeric, 6))), '[]'::jsonb)
          FROM t, box WHERE t.geom && box.g) AS trees,
         (SELECT ST_AsGeoJSON(ST_Transform(ST_Intersection(
             ST_UnaryUnion(ST_Collect(ST_SnapToGrid(shadow.g, 0.05))),
             (SELECT g FROM box_m)), 4326), 5)::jsonb
          FROM shadow) AS shadow`,
      {
        replacements: {
          ...bbox,
          reachM,
          withShadows,
          eastPerHeight,
          northPerHeight
        },
        type: QueryTypes.SELECT,
        transaction
      }
    )
  );
  return row;
}

module.exports = { findShadowArea };
