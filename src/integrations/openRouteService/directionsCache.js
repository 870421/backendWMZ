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

  function get(key, fetchRoutes) {
    if (!cacheSeconds) return fetchRoutes();
    const entry = entries.get(key);
    if (entry?.expires > clock()) {
      entries.delete(key);
      entries.set(key, entry);
      return Promise.resolve(entry.routes);
    }
    if (entry) remove(key);
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= MAX_PENDING) return fetchRoutes();

    const request = fetchRoutes()
      .then((routes) => {
        const size = Buffer.byteLength(JSON.stringify(routes)) * 3;
        if (size <= MAX_BYTES) {
          while (bytes + size > MAX_BYTES || entries.size >= cacheEntries) {
            remove(entries.keys().next().value);
          }
          entries.set(key, { routes, size, expires: clock() + cacheSeconds * 1000 });
          bytes += size;
        }
        return routes;
      })
      .finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  }

  return { get };
}

module.exports = { createDirectionsCache };
