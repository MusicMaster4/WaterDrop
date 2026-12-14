"use strict";

// Serialize decoding, coalesce concurrent requests from different clients
// and cache only small contact sheets. An unsupported codec gets a fallback.
function frameCache(render) {
  const cache = new Map();
  let queue = Promise.resolve();
  return function getFrames(file, base, current) {
    if (!render) return null;
    if (!cache.has(file)) {
      const work = queue.then(() => current() ? render(base, file.id) : null).catch(() => null);
      queue = work;
      cache.set(file, work);
      if (cache.size > 32) cache.delete(cache.keys().next().value);
    }
    return cache.get(file);
  };
}

module.exports = { frameCache };
