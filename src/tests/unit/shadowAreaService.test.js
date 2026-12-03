const { parseShadowAreaRequest } = require('../../domain/shadow/shadowAreaRequest');
const { getShadowArea } = require('../../services/shadow/shadowAreaService');

const query = (overrides = {}) => ({
  west: '-0.8850',
  south: '41.6520',
  east: '-0.8730',
  north: '41.6608',
  date: '2026-07-15',
  time: '13:00',
  ...overrides
});

describe('3D view area request', () => {
  it('reads the area, the date and the time', () => {
    expect(parseShadowAreaRequest(query())).toEqual({
      bbox: { west: -0.885, south: 41.652, east: -0.873, north: 41.6608 },
      date: '2026-07-15',
      time: '13:00'
    });
  });

  it.each([
    [{ west: 'abc' }, 'west'],
    [{ east: '-0.8900' }, 'east'],
    [{ north: '41.6500' }, 'north'],
    [{ east: '-0.8650' }, 'bbox'],
    [{ west: '-2.0000', east: '-1.9900' }, 'bbox'],
    [{ date: '15/07/2026' }, 'date'],
    [{ time: '13' }, 'time']
  ])('rejects %j', (overrides, field) => {
    expect(() => parseShadowAreaRequest(query(overrides))).toThrow(
      expect.objectContaining({
        status: 400,
        fields: expect.objectContaining({ [field]: expect.any(String) })
      })
    );
  });
});

describe('3D view area service', () => {
  const area = {
    buildings: [{ heightM: 12 }],
    trees: [{ heightM: 6 }],
    shadow: { type: 'Polygon' }
  };
  const repository = () => ({ findShadowArea: jest.fn().mockResolvedValue(area) });
  const sunAt = (elevationDegrees) => () => ({ azimuthDegrees: 180, elevationDegrees });
  const forecastWind = {
    speedKmh: 25,
    directionDeg: 315,
    source: 'forecast',
    time: '2026-07-15T13:00'
  };
  const windAt = jest.fn().mockResolvedValue(forecastWind);

  it('projects the shadows with the sun of that time, as the routes do', async () => {
    const repo = repository();
    const result = await getShadowArea(query(), {
      repository: repo,
      solarCalculator: sunAt(45),
      windAt
    });

    expect(result).toMatchObject({
      status: 'calculated',
      solarPosition: { azimuthDegrees: 180, elevationDegrees: 45 },
      buildings: area.buildings,
      trees: area.trees,
      shadow: area.shadow,
      wind: forecastWind
    });
    expect(windAt).toHaveBeenCalledWith({ date: '2026-07-15', time: '13:00' });
    const call = repo.findShadowArea.mock.calls[0][0];
    expect(call.withShadows).toBe(true);
    // Sun in the south at 45°: shadows point north, one metre per metre of height.
    expect(call.northPerHeight).toBeCloseTo(1);
    expect(call.eastPerHeight).toBeCloseTo(0);
    expect(call.reachM).toBeCloseTo(70);
  });

  it.each([
    [5, 'sun_too_low'],
    [-3, 'sun_below_horizon']
  ])('shows the buildings without shadow with the sun at %s°', async (elevation, status) => {
    const repo = repository();
    const result = await getShadowArea(query(), {
      repository: repo,
      solarCalculator: sunAt(elevation),
      windAt
    });

    expect(result.status).toBe(status);
    expect(result.shadow).toBeNull();
    expect(result.buildings).toEqual(area.buildings);
    expect(repo.findShadowArea.mock.calls[0][0]).toMatchObject({ withShadows: false, reachM: 0 });
  });

  it('still shows the shadows when the wind cannot be known', async () => {
    const result = await getShadowArea(query(), {
      repository: repository(),
      solarCalculator: sunAt(45),
      windAt: jest.fn().mockRejectedValue(Object.assign(new Error('down'), { status: 502 }))
    });

    expect(result.wind).toBeNull();
    expect(result.shadow).toEqual(area.shadow);
  });

  it('answers 400 for a time that does not exist', async () => {
    await expect(
      getShadowArea(query({ time: '25:00' }), { repository: repository() })
    ).rejects.toMatchObject({ status: 400 });
  });
});
