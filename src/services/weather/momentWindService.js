const { windMoment } = require('../../domain/weather/windForecast');
const { getWindForecast, getZaragozaWeather } = require('./weatherService');

/**
 * The Open-Meteo wind of a moment: the current one (cached five minutes) for now, and the hourly
 * forecast for another hour of the next 16 days. Without a forecast (past days, further days or
 * Open-Meteo failing) it is the current wind and `forecastUnavailable` says so. It throws if the
 * current wind is needed and Open-Meteo fails. Used by the routes and by the 3D view.
 */
async function getWindAt(
  when,
  { weather = getZaragozaWeather, forecast = getWindForecast, now = Date.now } = {}
) {
  const moment = windMoment(when, now());
  if (moment.kind === 'forecast') {
    try {
      const forecastWind = await forecast(moment);
      return {
        speedKmh: forecastWind.speedKmh,
        directionDeg: forecastWind.directionDeg,
        source: 'forecast',
        time: forecastWind.time
      };
    } catch {
      // Without the forecast, the current wind; the answer says it is not the one of that moment.
    }
  }
  const current = await weather();
  return {
    speedKmh: current.windSpeed,
    directionDeg: current.windDirection,
    source: 'open-meteo',
    time: current.time,
    ...(moment.kind === 'now' ? {} : { forecastUnavailable: true })
  };
}

module.exports = { getWindAt };
