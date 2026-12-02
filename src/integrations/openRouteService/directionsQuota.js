const { createHash, randomUUID } = require('node:crypto');
const { candidateSearchConfig } = require('../../config/candidateSearchConfig');
const { updateQuota } = require('../../repositories/directionsQuotaRepository');
const { httpError } = require('../../utils/httpError');

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const LEASE_MS = 15_000;

const keyHash = (key) => createHash('sha256').update(key).digest('hex');
const quotaError = () =>
  httpError(429, 'El servicio de rutas ha alcanzado su límite. Inténtalo más tarde.');

function headerNumber(headers, name) {
  const value = headers?.get(name);
  return value == null || value === '' ? null : Number(value);
}

function readProviderQuota(headers, now) {
  const rawReset = headerNumber(headers, 'x-ratelimit-reset');
  const reset = rawReset * 1000;
  const remaining = headerNumber(headers, 'x-ratelimit-remaining');
  const rawRetry = headers?.get('retry-after');
  const retryMs = /^\d+$/.test(rawRetry ?? '')
    ? Number(rawRetry) * 1000
    : Date.parse(rawRetry) - now;
  return {
    remaining: Number.isInteger(remaining) && remaining >= 0 ? remaining : null,
    reset: reset > now && reset <= now + DAY_MS + MINUTE_MS ? reset : null,
    retryMs: retryMs > 0 ? Math.min(retryMs, DAY_MS) : null
  };
}

function createDirectionsQuota(config, update, clock = Date.now) {
  const states = new Map();
  const change =
    update ??
    ((hash, mutate) => {
      if (!states.has(hash)) states.set(hash, {});
      return Promise.resolve(mutate(states.get(hash), clock()));
    });

  function acquire(hash, optional) {
    const id = randomUUID();
    return change(hash, (state, now) => {
      Object.assign(state, {
        minute: (state.minute ?? []).filter((time) => time > now - MINUTE_MS),
        active: (state.active ?? []).filter((lease) => lease.until > now)
      });
      if (state.dayEnd <= now) Object.assign(state, { dayEnd: null, day: 0 });
      if (state.providerEnd <= now) Object.assign(state, { providerEnd: null, remaining: null });
      const minuteReserve = optional ? Math.min(config.reserveMinute, config.perMinute) : 0;
      const dayReserve = optional ? Math.min(config.reserveDay, config.perDay) : 0;
      const available = Math.min(
        config.perMinute - minuteReserve - state.minute.length,
        config.perDay - dayReserve - (state.day ?? 0),
        (state.remaining ?? Infinity) - dayReserve
      );
      if (available <= 0 || state.blockedUntil > now) return { denied: true };
      if (state.active.length >= config.concurrency) return { busy: true };

      state.active.push({ id, until: now + LEASE_MS });
      state.minute.push(now);
      Object.assign(state, { dayEnd: state.dayEnd ?? now + DAY_MS, day: (state.day ?? 0) + 1 });
      if (state.remaining != null) Object.assign(state, { remaining: state.remaining - 1 });
      return { id, remaining: available - 1 };
    });
  }

  function release(hash, id, response) {
    return change(hash, (state, now) => {
      Object.assign(state, { active: (state.active ?? []).filter((lease) => lease.id !== id) });
      const { remaining, reset, retryMs } = readProviderQuota(response?.headers, now);
      const dailyLimited = response?.status === 403 && response.quotaExceeded;
      if (remaining !== null || dailyLimited) {
        const providerEnd = reset ?? state.dayEnd ?? now + DAY_MS;
        const reported = dailyLimited ? 0 : remaining;
        const samePeriod =
          state.providerEnd > now && Math.abs(state.providerEnd - providerEnd) < MINUTE_MS;
        Object.assign(state, {
          remaining: samePeriod ? Math.min(state.remaining ?? reported, reported) : reported,
          providerEnd,
          dayEnd: reset ?? state.dayEnd
        });
      }
      if (response?.status === 429) {
        Object.assign(state, {
          blockedUntil: Math.max(state.blockedUntil ?? 0, now + (retryMs ?? MINUTE_MS))
        });
      }
    });
  }

  return { acquire, release };
}

const directionsQuota = createDirectionsQuota(
  candidateSearchConfig,
  candidateSearchConfig.sharedQuota ? updateQuota : null
);

module.exports = { createDirectionsQuota, directionsQuota, keyHash, quotaError };
