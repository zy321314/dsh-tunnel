export async function probeNodes(names, probe, { signal, onProgress } = {}) {
  signal?.throwIfAborted();
  const results = Object.create(null);
  let cursor = 0;
  let completed = 0;
  const workers = Array.from({ length: Math.min(4, names.length) }, async () => {
    while (cursor < names.length) {
      signal?.throwIfAborted();
      const name = names[cursor++];
      try {
        const delay = await probe(name, signal);
        results[name] = Number.isFinite(delay) && delay > 0 ? delay : null;
      } catch {
        signal?.throwIfAborted();
        results[name] = null;
      }
      signal?.throwIfAborted();
      onProgress?.({ results: { ...results }, tested: ++completed, total: names.length });
    }
  });
  await Promise.all(workers);
  signal?.throwIfAborted();
  const ranked = names
    .filter((name) => Number.isFinite(results[name]))
    .sort((left, right) => results[left] - results[right]);
  return { results, ranked, tested: names.length, total: names.length };
}
