// Bound both the entry count and retained data. It contains only normalized ORS responses.
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PENDING = 32;

function createDirectionsCache({ cacheSeconds, cacheEntries }, clock = Date.now) {
  const entries = new Map();
  const pending = new Map();
  let bytes = 0;

  function remove(key) {
    bytes -= entries.get(key).size;
    entries.delete(key);
  }

  function get(key, fetchRoutes, { group, profile, onReuse } = {}) {
    if (!cacheSeconds) return fetchRoutes();
    const entry = entries.get(key);
    if (entry?.expires > clock()) {
      entries.delete(key);
      entries.set(key, entry);
      onReuse?.();
      return Promise.resolve(entry.routes);
    }
    if (entry) remove(key);
    if (pending.has(key)) {
      onReuse?.();
      return pending.get(key);
    }
    if (pending.size >= MAX_PENDING) return fetchRoutes();

    const request = fetchRoutes()
      .then((routes) => {
        const size = Buffer.byteLength(JSON.stringify(routes)) * 3;
        if (size <= MAX_BYTES) {
          while (bytes + size > MAX_BYTES || entries.size >= cacheEntries) {
            remove(entries.keys().next().value);
          }
          entries.set(key, {
            routes,
            size,
            group,
            profile,
            expires: clock() + cacheSeconds * 1000
          });
          bytes += size;
        }
        return routes;
      })
      .finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  }

  function list(group) {
    const saved = [];
    entries.forEach((entry, key) => {
      if (entry.expires <= clock()) remove(key);
      else if (entry.group === group) saved.push({ profile: entry.profile, routes: entry.routes });
    });
    return saved;
  }

  return { get, list };
}

module.exports = { createDirectionsCache };
