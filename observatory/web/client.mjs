export function createClient(baseURL, { fetchImpl = globalThis.fetch, EventSourceImpl = globalThis.EventSource } = {}) {
  const base = new URL(baseURL);
  const get = async (path, { signal } = {}) => {
    const response = await fetchImpl(new URL(path, base), { signal, credentials: 'omit' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  };
  return {
    read(selection, options) {
      const query = new URLSearchParams();
      for (const key of ['team', 'session', 'role', 'from', 'to']) if (selection[key]) query.set(key, selection[key]);
      return get(`api/snapshot?${query}`, options);
    },
    evidence(id, options) { return get(`api/evidence?${new URLSearchParams({ id })}`, options); },
    subscribe(after, onChange, onStatus) {
      const stream = new EventSourceImpl(new URL(`api/events?after=${after}`, base));
      let timer, pending, closed = false;
      const change = event => {
        try { pending = JSON.parse(event.data); } catch { onStatus('error'); return; }
        clearTimeout(timer);
        timer = setTimeout(() => { if (!closed) onChange(pending); }, 100);
      };
      const reset = () => { onStatus('reset'); onChange({ reset: true }); };
      const open = () => onStatus('connected');
      const error = () => onStatus('disconnected');
      stream.addEventListener('change', change); stream.addEventListener('reset', reset); stream.addEventListener('open', open); stream.addEventListener('error', error);
      return () => { closed = true; clearTimeout(timer); for (const [kind, fn] of [['change', change], ['reset', reset], ['open', open], ['error', error]]) stream.removeEventListener(kind, fn); stream.close(); };
    },
  };
}
