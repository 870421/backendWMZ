const { DateTime } = require('luxon');

const ZARAGOZA_TIME_ZONE = 'Europe/Madrid';
// Days of hourly forecast that Open-Meteo gives: today and the next 15.
const FORECAST_DAYS = 16;
// A route asked for within this many minutes of now uses the current wind, as before.
const NOW_TOLERANCE_MINUTES = 60;

/**
 * Which wind suits the moment of a route: the current one (`now`), the forecast of one hour of one
 * day (`forecast`), or none because Open-Meteo has no forecast for that day (`unavailable`: past
 * days and more than 15 days ahead).
 */
function windMoment({ date, time, timeZone = ZARAGOZA_TIME_ZONE } = {}, now = Date.now()) {
  if (typeof date !== 'string' || typeof time !== 'string') return { kind: 'now' };
  const moment = DateTime.fromISO(`${date}T${time}`, { zone: timeZone });
  if (!moment.isValid) return { kind: 'now' };
  const current = DateTime.fromMillis(now, { zone: timeZone });
  if (Math.abs(moment.diff(current, 'minutes').minutes) <= NOW_TOLERANCE_MINUTES) {
    return { kind: 'now' };
  }
  const { days } = moment.startOf('day').diff(current.startOf('day'), 'days');
  if (days < 0 || days >= FORECAST_DAYS) return { kind: 'unavailable' };
  // The hour of the forecast closest to the time (23:40 stays at 23:00, the last hour of the day).
  const hour = Math.min(23, moment.minute >= 30 ? moment.hour + 1 : moment.hour);
  return { kind: 'forecast', date: moment.toISODate(), hour };
}

/** The wind of one hour of the hourly Open-Meteo answer for one day. */
function windAtHour(payload, date, hour) {
  const hourly = payload?.hourly;
  const time = `${date}T${String(hour).padStart(2, '0')}:00`;
  const index = Array.isArray(hourly?.time) ? hourly.time.indexOf(time) : -1;
  const speedKmh = hourly?.wind_speed_10m?.[index];
  const directionDeg = hourly?.wind_direction_10m?.[index];
  if (
    index < 0 ||
    !Number.isFinite(speedKmh) ||
    speedKmh < 0 ||
    !Number.isFinite(directionDeg) ||
    directionDeg < 0 ||
    directionDeg > 360
  ) {
    throw Object.assign(new Error('Invalid weather forecast response.'), { status: 502 });
  }
  const gusts = hourly.wind_gusts_10m?.[index];
  return {
    speedKmh,
    directionDeg,
    gustsKmh: Number.isFinite(gusts) ? gusts : null,
    time
  };
}

module.exports = { FORECAST_DAYS, NOW_TOLERANCE_MINUTES, windAtHour, windMoment };
