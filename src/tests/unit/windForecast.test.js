const { windAtHour, windMoment } = require('../../domain/weather/windForecast');
const { clearWeatherCache, getWindForecast } = require('../../services/weather/weatherService');

// 4 December 2026 at 10:00 in Zaragoza (winter time, UTC+1).
const NOW = Date.parse('2026-12-04T09:00:00Z');

describe('wind of the moment of a route', () => {
  it.each([
    [{}, { kind: 'now' }],
    [{ date: '2026-12-04', time: '10:45' }, { kind: 'now' }],
    [{ date: '2026-12-04', time: '09:10' }, { kind: 'now' }],
    [
      { date: '2026-12-04', time: '18:20' },
      { kind: 'forecast', date: '2026-12-04', hour: 18 }
    ],
    [
      { date: '2026-12-05', time: '07:30' },
      { kind: 'forecast', date: '2026-12-05', hour: 8 }
    ],
    [
      { date: '2026-12-19', time: '23:45' },
      { kind: 'forecast', date: '2026-12-19', hour: 23 }
    ],
    [{ date: '2026-12-20', time: '12:00' }, { kind: 'unavailable' }],
    [{ date: '2026-12-03', time: '12:00' }, { kind: 'unavailable' }],
    [{ date: '2026-12-04', time: 'tarde' }, { kind: 'now' }]
  ])('%j → %j', (when, expected) => {
    expect(windMoment(when, NOW)).toEqual(expected);
  });
});

describe('hourly forecast of Open-Meteo', () => {
  const payload = {
    hourly: {
      time: ['2026-12-05T07:00', '2026-12-05T08:00'],
      wind_speed_10m: [12.5, 20],
      wind_direction_10m: [300, 310],
      wind_gusts_10m: [30, null]
    }
  };

  it('takes the wind of the hour', () => {
    expect(windAtHour(payload, '2026-12-05', 8)).toEqual({
      speedKmh: 20,
      directionDeg: 310,
      gustsKmh: null,
      time: '2026-12-05T08:00'
    });
  });

  it('rejects an hour that is missing or not valid', () => {
    expect(() => windAtHour(payload, '2026-12-05', 9)).toThrow(
      expect.objectContaining({ status: 502 })
    );
    expect(() =>
      windAtHour({ hourly: { ...payload.hourly, wind_direction_10m: [400, 310] } }, '2026-12-05', 7)
    ).toThrow(expect.objectContaining({ status: 502 }));
  });

  it('asks Open-Meteo once per day while the forecast is recent', async () => {
    clearWeatherCache();
    const provider = jest.fn().mockResolvedValue(payload);

    const first = await getWindForecast({ date: '2026-12-05', hour: 7 }, { now: NOW, provider });
    const second = await getWindForecast({ date: '2026-12-05', hour: 8 }, { now: NOW, provider });
    await getWindForecast({ date: '2026-12-05', hour: 8 }, { now: NOW + 31 * 60 * 1000, provider });

    expect(first.speedKmh).toBe(12.5);
    expect(second.speedKmh).toBe(20);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(provider).toHaveBeenCalledWith('2026-12-05');
  });
});
