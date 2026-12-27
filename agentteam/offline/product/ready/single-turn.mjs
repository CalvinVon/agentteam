// Private adapter state. The owner supplies one pre-authorized attempt and its
// input. No transport, lookup by id, grant creation or retry lives here.
export function singleTurn({ attemptId, identity, match, read, request, stop, input }) {
  let state = 'idle', startId, interruptId, turnId, started, terminal, accepted, interruptAck;
  const events = [];
  const active = Promise.withResolvers();
  const done = Promise.withResolvers();
  const deny = code => { throw Object.assign(new Error(code), { code }); };

  function check(ref) {
    match(ref);
    if (typeof attemptId !== 'string' || !attemptId || ref.attemptId !== attemptId) deny('attempt_mismatch');
  }
  function close() {
    if (state === 'idle' || state === 'checking') state = 'stopped';
    else if (state === 'starting' || state === 'running' || state === 'interrupting') state = 'unknown';
    active.resolve(false);
    done.resolve(state);
  }
  function reconcile() {
    if (state === 'unknown' || state === 'stopped' || !accepted || !started) return;
    if (state === 'starting') {
      state = 'running';
      active.resolve(true);
    }
    if (terminal && (state !== 'interrupting' || interruptAck)) {
      state = terminal;
      done.resolve(state);
    }
  }
  function bind(turn) {
    if (!turn?.id || typeof turn.id !== 'string' || (turnId && turn.id !== turnId)) return false;
    turnId = turn.id;
    return true;
  }
  function observe({ method, params }) {
    if (startId == null || params?.threadId !== identity.threadId) return stop('turn_mismatch');
    if (method !== 'turn/started' && method !== 'turn/completed') return stop('unexpected_turn');
    const turn = params.turn;
    if (!bind(turn)) return stop('turn_mismatch');
    if (events.some(e => e.method === method && e.status === turn.status)) return;
    events.push({ method, threadId: params.threadId, turnId: turn.id, status: turn.status });
    if (method === 'turn/started' && !started && turn.status === 'inProgress') started = true;
    else if (method === 'turn/completed' && started && !terminal &&
      ['completed', 'interrupted', 'failed'].includes(turn.status)) terminal = turn.status;
    else return stop('unexpected_turn');
    reconcile();
  }

  async function start(ref) {
    check(ref);
    if (state === 'stopped') deny('stopped');
    if (state !== 'idle') deny(['checking', 'starting', 'running', 'interrupting'].includes(state) ? 'busy' : 'spent');
    state = 'checking';
    try {
      const current = await read(identity, false);
      if (state !== 'checking' || !current.ready || current.state !== 'idle') deny('not_ready');
      state = 'starting';
      const result = await request('turn/start', { threadId: identity.threadId, input }, id => { startId = id; });
      if (!bind(result?.turn) || result.turn.status !== 'inProgress') deny('turn_mismatch');
      accepted = true;
      reconcile();
    } catch (error) {
      stop(error.code ?? 'start_error');
      throw error;
    }
  }
  async function interrupt(ref) {
    check(ref);
    if (!turnId || ref.turnId !== turnId) deny('turn_mismatch');
    if (state !== 'running' || terminal) deny('not_running');
    state = 'interrupting';
    try {
      const result = await request('turn/interrupt', { threadId: identity.threadId, turnId }, id => { interruptId = id; });
      if (!result || typeof result !== 'object' || Array.isArray(result)) deny('interrupt_error');
      interruptAck = true;
      reconcile();
    } catch (error) {
      stop(error.code ?? 'interrupt_error');
      throw error;
    }
  }
  return Object.freeze({ start, interrupt, observe, close, active: active.promise, done: done.promise,
    snapshot: () => ({ state, attemptId, startId, accepted, turnId, interruptId, interruptAck, events: [...events] }) });
}
