/** Shared in-memory storage double for context and memory modules. */
export function createMemoryStorage(initial = {}, options = {}) {
  const { clone = false, delay = 0 } = options;
  const copy = (value) =>
    clone && value !== undefined ? JSON.parse(JSON.stringify(value)) : value;
  const data = copy(initial) ?? {};
  let writes = 0;
  let writesInFlight = 0;
  const wait = () => (delay > 0 ? new Promise((resolve) => setTimeout(resolve, delay)) : null);
  return {
    data,
    peek: () => copy(data),
    get writes() {
      return writes;
    },
    get writesInFlight() {
      return writesInFlight;
    },
    async get(keys) {
      const snapshot = copy(data);
      if (delay > 0) await wait();
      const result = {};
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        if (Object.prototype.hasOwnProperty.call(snapshot, key)) result[key] = snapshot[key];
      }
      return result;
    },
    async set(values) {
      writes += 1;
      writesInFlight += 1;
      if (delay > 0) await wait();
      Object.assign(data, copy(values));
      writesInFlight -= 1;
    },
  };
}
