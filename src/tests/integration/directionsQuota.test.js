const { randomUUID } = require('node:crypto');
const { sequelize } = require('../../config/database');
const { createDirectionsQuota } = require('../../integrations/openRouteService/directionsQuota');
const { updateQuota } = require('../../repositories/directionsQuotaRepository');
const { findPromisingSegments } = require('../../repositories/routeWaypointRepository');

describe('shared quota and waypoint corridor (PostgreSQL/PostGIS)', () => {
  afterAll(() => sequelize.close());

  it('coordinates two independent processes through the same quota row', async () => {
    const config = { perMinute: 4, perDay: 6, concurrency: 2, reserveMinute: 1, reserveDay: 2 };
    const key = randomUUID();
    const first = createDirectionsQuota(config, updateQuota);
    const second = createDirectionsQuota(config, updateQuota);
    try {
      const attempts = await Promise.all([
        first.acquire(key, false),
        second.acquire(key, false),
        first.acquire(key, false)
      ]);
      expect(attempts.filter(({ id }) => id)).toHaveLength(2);
      expect(attempts.filter(({ busy }) => busy)).toHaveLength(1);
      await Promise.all(attempts.filter(({ id }) => id).map(({ id }) => second.release(key, id)));
      const optional = await first.acquire(key, true);
      expect(optional).toHaveProperty('id');
      expect(await second.acquire(key, true)).toEqual({ denied: true });
      expect(await second.acquire(key, false)).toHaveProperty('id');
    } finally {
      await sequelize.query('DELETE FROM ors_directions_quota WHERE key_hash = $1', {
        bind: [key]
      });
    }
  });

  it('uses the walking route as an indexed corridor with coordinates in Zaragoza', async () => {
    const sourceId = randomUUID();
    const reference = {
      geometry: {
        type: 'LineString',
        coordinates: [
          [-0.887, 41.649],
          [-0.88, 41.656]
        ]
      }
    };
    const [[{ id }]] = await sequelize.query(
      `INSERT INTO street_segments (source, source_id, osm_way_id, highway, geom, length_m)
       VALUES ('candidate-test', $1, 120, 'footway',
         ST_GeomFromText('LINESTRING(-0.8834 41.6522, -0.8831 41.6525)', 4326), 41)
       RETURNING id`,
      { bind: [sourceId] }
    );
    try {
      const result = await findPromisingSegments(reference, [reference], 110, 1500);
      expect(result.length).toBeLessThanOrEqual(42);
      expect(result).toContainEqual(
        expect.objectContaining({
          segmentId: id,
          geometry: expect.objectContaining({ type: 'LineString' })
        })
      );
      expect(result.every(({ offsetM }) => offsetM >= 16)).toBe(true);
    } finally {
      await sequelize.query('DELETE FROM street_segments WHERE source = $1 AND source_id = $2', {
        bind: ['candidate-test', sourceId]
      });
    }
  });
});
