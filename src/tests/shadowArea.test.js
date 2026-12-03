const request = require('supertest');

jest.mock('../api/middleware/requireAuth', () => ({
  requireAuth: (_req, _res, next) => next()
}));
jest.mock('../services/shadow/shadowAreaService', () => ({
  getShadowArea: jest.fn()
}));

const { createApp } = require('../app');
const { getShadowArea } = require('../services/shadow/shadowAreaService');

describe('GET /api/shadows/area', () => {
  beforeEach(() => {
    getShadowArea.mockReset();
  });

  it('returns the buildings, trees and shadow of the area', async () => {
    getShadowArea.mockResolvedValue({
      status: 'calculated',
      buildings: [],
      trees: [],
      shadow: null
    });

    const response = await request(createApp()).get(
      '/api/shadows/area?west=-0.885&south=41.652&east=-0.873&north=41.66&date=2026-07-15&time=13:00'
    );

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('calculated');
    expect(getShadowArea).toHaveBeenCalledWith(
      expect.objectContaining({ west: '-0.885', date: '2026-07-15', time: '13:00' })
    );
  });

  it('returns the error status of the service', async () => {
    getShadowArea.mockRejectedValue(
      Object.assign(new Error('Parámetros no válidos.'), { status: 400, fields: { west: 'x' } })
    );

    const response = await request(createApp()).get('/api/shadows/area');

    expect(response.status).toBe(400);
    expect(response.body.error.fields).toEqual({ west: 'x' });
  });
});
