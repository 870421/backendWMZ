const { normalizeCurrentWeather } = require('../../domain/weather/weatherData');
const { windAtHour } = require('../../domain/weather/windForecast');
const { getCurrentWeather, getHourlyWind } = require('../../integrations/openMeteo/weatherClient');

const WEATHER_CACHE_TTL_MS = 5 * 60 * 1000;
let cacheEntry = null;
let pendingRequest = null;

async function getZaragozaWeather({ now = Date.now(), provider = getCurrentWeather } = {}) {
  if (cacheEntry && cacheEntry.expiresAt > now) return cacheEntry.value;
  if (pendingRequest) return pendingRequest;

  pendingRequest = (async () => {
    const weather = normalizeCurrentWeather(await provider());
    const value = { ...weather, fetchedAt: new Date().toISOString() };
    cacheEntry = { value, expiresAt: now + WEATHER_CACHE_TTL_MS };
    return value;
  })();

  try {
    return await pendingRequest;
  } finally {
    pendingRequest = null;
  }
}

// The forecast of one day changes little: it is kept 30 minutes, at most a few days at a time.
const FORECAST_CACHE_TTL_MS = 30 * 60 * 1000;
const FORECAST_CACHE_DAYS = 20;
const forecastCache = new Map();
const pendingForecasts = new Map();

/** The forecast wind of one hour of one day (routes of another moment). */
async function getWindForecast(
  { date, hour },
  { now = Date.now(), provider = getHourlyWind } = {}
) {
  const cached = forecastCache.get(date);
  if (cached && cached.expiresAt > now) return windAtHour(cached.payload, date, hour);
  if (!pendingForecasts.has(date)) {
    pendingForecasts.set(
      date,
      (async () => {
        const payload = await provider(date);
        forecastCache.delete(date);
        forecastCache.set(date, { payload, expiresAt: now + FORECAST_CACHE_TTL_MS });
        if (forecastCache.size > FORECAST_CACHE_DAYS) {
          forecastCache.delete(forecastCache.keys().next().value);
        }
        return payload;
      })().finally(() => pendingForecasts.delete(date))
    );
  }
  return windAtHour(await pendingForecasts.get(date), date, hour);
}

function clearWeatherCache() {
  cacheEntry = null;
  pendingRequest = null;
  forecastCache.clear();
  pendingForecasts.clear();
}

module.exports = {
  FORECAST_CACHE_TTL_MS,
  WEATHER_CACHE_TTL_MS,
  clearWeatherCache,
  getWindForecast,
  getZaragozaWeather
};
