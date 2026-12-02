const { candidateSearchConfig } = require('../../config/candidateSearchConfig');
const { env } = require('../../config/env');

function boundedCache(maximum, ttl) {
  const entries = new Map();
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry || entry.expires <= Date.now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value) {
      if (!ttl) return;
      entries.delete(key);
      if (entries.size >= maximum) entries.delete(entries.keys().next().value);
      entries.set(key, { value, expires: Date.now() + ttl });
    }
  };
}

const ttl = env.nodeEnv === 'test' ? 0 : candidateSearchConfig.cacheSeconds * 1000;
const coverageCache = boundedCache(48, ttl);
const greenCache = boundedCache(4000, ttl);
const shadeCache = boundedCache(4000, ttl);
const opennessCache = boundedCache(4000, ttl);

module.exports = { coverageCache, greenCache, shadeCache, opennessCache };
