import { consumeMount } from './inbox-turn.mjs';
import { binarySha256, threadParams, checkLaunch } from './inbox-tool.mjs';
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { verifyRuntime } from '../version.mjs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { reserveInstance } from './instance-pool.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const version = '0.180.0';
const fail = (code, details = {}) => Object.assign(new Error(code), { code, ...details });
const knownErrors = new Set([
  'ephemeral threads do not support includeTurns',
  'failed to load configuration: Failed to synchronize managed preferences',
]);

function launch(root, use, local) {
  // Resolve the installed native executable, never a shell, npm shim or daemon.
  verifyRuntime();
  const binary = '/Users/didi/.npm-global/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex';
  if (realpathSync(binary) !== binary) throw fail('binary_mismatch');
  const sha = createHash('sha256').update(readFileSync(binary)).digest('hex');
  if (sha !== binarySha256) throw fail('binary_mismatch');
  const env = { PATH: '/usr/bin:/bin', HOME: join(root, 'home'), CODEX_HOME: join(root, 'codex'), TMPDIR: join(root, 'tmp') };
  const cwd = join(root, 'work');
  for (const dir of [env.HOME, env.CODEX_HOME, env.TMPDIR, cwd]) mkdirSync(dir, { mode: 0o700 });
  let profile = readFileSync(join(here, 'isolation.sb'), 'utf8');
  let url = 'https://agentteam.invalid/v1';
  if (local) {
    url = 'http://127.0.0.1:' + local.port + '/v1/' + local.attemptId;
    profile += '\n(allow network-outbound (remote tcp4 "localhost:' + local.port + '"))';
    profile += '\n(deny file-write* (subpath (param "WORK")))';
  }
  const child = childProcess.spawn('/usr/bin/sandbox-exec', [
    '-D', 'ROOT=' + root, '-D', 'WORK=' + cwd, '-D', 'CODEX=' + binary, '-p', profile, binary,
    '--no-daemon', 'app-server', '--listen', 'stdio://',
    '-c', 'model_provider="isolated"', '-c', local ? 'model="local-inbox"' : 'model="gpt-5"',
    '-c', 'model_providers.isolated={name="Isolated",base_url="' + url + '",wire_api="responses",supports_websockets=false,requires_openai_auth=false,request_max_retries=0,stream_max_retries=0}',
    ...(local ? ['-c', 'features.shell_tool=false', '-c', 'features.apps=false', '-c', 'web_search="disabled"'] : []),
    '-c', 'cli_auth_credentials_store="file"', '-c', 'analytics.enabled=false',
    '-c', 'check_for_update_on_startup=false', '-c', 'features.shell_snapshot=false',
  ], { env, cwd, stdio: ['pipe', 'pipe', 'pipe', ...(use ? [use.beforeSpawn()] : [])] });
  return { child, cwd, sha, home: env.CODEX_HOME };
}

// One owner, one private pipe, one new thread. No attach, raw RPC, retry or resume.
export async function createManagedCodex({ signal, pool, mount } = {}) {
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw fail('invalid_signal');
  if (signal?.aborted) throw fail('stopped');
  const local = mount === undefined ? null : consumeMount(mount);
  if (local && !pool) throw fail('invalid_pool');
  const use = pool === undefined ? null : reserveInstance(pool);
  const root = use?.root ?? mkdtempSync(join(here, '.instance-'));
  let instance;
  try { instance = launch(root, use, local); }
  catch {
    if (!use) rmSync(root, { recursive: true, force: true });
    throw fail('launch_failed');
  } finally { use?.launched(instance?.child); }
  const { child, cwd, home } = instance;
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const frames = [];
  let stderrLines = 0, websocketErrors = 0;
  createInterface({ input: child.stderr }).on('line', line => {
    stderrLines++;
    if (/websocket/i.test(line)) websocketErrors++;
  }).on('error', () => stop('disconnected'));
  let inbox, pending, stopped, identity, sequence = 0, turnEvents = 0;
  let startedId, startedSession, startedCount = 0, afterStop = 0, mismatch = false;
  function startedState() {
    if (mismatch) return 'mismatched';
    if (!startedCount) return 'unobserved';
    return identity ? 'matched' : 'unverified';
  }
  function evidence() {
    const started = startedState();
    return { started, startedMatched: started === 'matched' ? true : started === 'mismatched' ? false : null,
      startedCount, afterStop };
  }
  // Compare before and after the response. Never replace an earlier conflicting ID.
  function observeStarted(thread) {
    startedCount++;
    if (stopped || child.stdin.writableEnded) afterStop++;
    const id = thread?.id, session = thread?.sessionId;
    const expectedId = identity?.threadId ?? startedId;
    const expectedSession = identity?.sessionId ?? startedSession;
    if (!frames.includes('thread/start') || !id || typeof id !== 'string'
      || (session !== undefined && (!session || typeof session !== 'string'))
      || (expectedId && expectedId !== id) || (expectedSession && session !== undefined && expectedSession !== session)) {
      mismatch = true;
      stop('thread_mismatch');
    }
    startedId ??= id;
    startedSession ??= session;
  }
  let finish;
  const closed = new Promise(resolve => { finish = resolve; });
  const abort = () => stop('stopped');
  let term, kill, deadline;

  function stop(reason) {
    if (stopped) return closed;
    stopped = reason;
    inbox?.close();
    signal?.removeEventListener('abort', abort);
    settle(fail(reason));
    if (!child.stdin.writableEnded) child.stdin.end();
    // Only the ChildProcess we created. Never look up or signal by supplied PID.
    term = setTimeout(() => child.kill('SIGTERM'), 1000);
    kill = setTimeout(() => child.kill('SIGKILL'), 2000);
    deadline = setTimeout(() => finish({ reason, exited: false, removed: false, pipeClosed: false, ...evidence() }), 3500);
    return closed;
  }

  child.once('close', (code, signalName) => {
    stop('disconnected');
    clearTimeout(term);
    clearTimeout(kill);
    clearTimeout(deadline);
    lines.close();
    const receipt = { reason: stopped, exited: !!child.pid && (code !== null || !!signalName),
      code, signal: signalName, frames: [...frames], turnEvents, stderrLines, websocketErrors, pipeClosed: true, ...evidence() };
    try {
      receipt.workEmpty = readdirSync(cwd).length === 0;
      receipt.authFileAbsent = !existsSync(join(home, 'auth.json'));
    } catch { receipt.inspectionFailed = true; }
    try {
      if (!use) rmSync(root, { recursive: true, force: true });
      else if (!receipt.exited || !use.remove()) receipt.cleanupFailed = true;
    } catch { receipt.cleanupFailed = true; }
    finish({ ...receipt, removed: !receipt.cleanupFailed && !existsSync(root) });
  });
  child.once('exit', () => stop('disconnected'));
  child.on('error', () => stop('child_error'));
  child.stdin.on('error', () => stop('disconnected'));
  child.stdin.once('finish', () => stop('disconnected'));
  lines.on('error', () => stop('disconnected'));
  lines.once('close', () => stop('disconnected'));
  signal?.addEventListener('abort', abort, { once: true });

  function settle(error, result) {
    if (!pending) return;
    clearTimeout(pending.timer);
    const call = pending;
    pending = null;
    if (error) call.reject(error);
    else call.resolve(result);
  }

  lines.on('line', line => {
    let frame;
    try { frame = JSON.parse(line); }
    catch { stop('invalid_frame'); return; }
    if (!stopped && inbox && typeof frame?.method === 'string'
      && ('id' in frame || frame.method.startsWith('turn/') || frame.method.startsWith('item/'))) {
      if (frame.method.startsWith('turn/')) turnEvents++;
      try { inbox.observe(frame); }
      catch (error) { stop(error.code ?? 'unexpected_frame'); }
      return;
    }
    if (typeof frame?.method === 'string' && frame.method.startsWith('turn/')) {
      turnEvents++;
      stop('unexpected_turn');
      return;
    }
    // Stop seals writes immediately. Keep observing the private stdout until close.
    if (frame?.method === 'thread/started' && !('id' in frame)) {
      observeStarted(frame.params?.thread);
      return;
    }
    if (stopped) return;
    if (typeof frame?.method === 'string') {
      if ('id' in frame) { stop('server_request'); return; }
      return;
    }
    if (!pending || frame?.id !== pending.id || ('result' in frame) === ('error' in frame)) {
      stop('invalid_frame');
      return;
    }
    if ('error' in frame) {
      const error = frame.error;
      if (!Number.isInteger(error?.code)) { stop('invalid_frame'); return; }
      settle(fail('rpc_error', { method: pending.method, rpcCode: error.code,
        reason: knownErrors.has(error.message) ? error.message : 'redacted' }));
    } else if (pending.method === 'thread/start') {
      // Bind before another line (including EOF) can be delivered in the same chunk.
      try { settle(null, acceptStart(frame.result)); }
      catch (error) { settle(error); stop(error.code ?? 'startup_failed'); }
    } else settle(null, frame.result);
  });

  function write(frame) {
    if (stopped || child.stdin.writableEnded) throw fail('closed');
    frames.push(frame.method);
    child.stdin.write(JSON.stringify(frame) + '\n');
  }
  function request(method, params, record) {
    if (stopped || child.stdin.writableEnded) throw fail('closed');
    if (pending) throw fail('busy');
    if (method === 'turn/start') inbox.beforeStart();
    const id = ++sequence;
    record?.(id);
    return new Promise((resolve, reject) => {
      pending = { id, method, resolve, reject, timer: setTimeout(() => stop('timeout'), 12000) };
      write({ id, method, params });
    });
  }

  function verifyThread(thread) {
    if (!thread?.id || typeof thread.id !== 'string' || !thread.sessionId || typeof thread.sessionId !== 'string'
      || (identity && (identity.threadId !== thread.id || identity.sessionId !== thread.sessionId))) {
      stop('thread_mismatch');
      throw fail('thread_mismatch');
    }
    if (thread.modelProvider !== 'isolated' || thread.cwd !== cwd || thread.ephemeral !== true || thread.path != null || thread.cliVersion !== version
      || !Array.isArray(thread.turns) || thread.turns.length !== 0 || thread.status?.type !== 'idle') {
      stop('unexpected_thread');
      throw fail('unexpected_thread');
    }
    if (stopped) throw fail('closed');
    return { state: thread.status.type, ephemeral: true, turnsReturned: thread.turns.length };
  }

  function acceptStart(start) {
    if (start?.modelProvider !== 'isolated' || start.cwd !== cwd || start.approvalPolicy !== 'never' || start.sandbox?.type !== 'readOnly'
      || start.sandbox.networkAccess !== false || !Array.isArray(start.instructionSources) || start.instructionSources.length !== 0)
      throw fail('policy_mismatch');
    const { state, ...created } = verifyThread(start.thread);
    identity = Object.freeze({ connectionId: randomUUID(), threadId: start.thread.id, sessionId: start.thread.sessionId });
    if ((startedId && startedId !== identity.threadId) || (startedSession && startedSession !== identity.sessionId)) {
      mismatch = true;
      throw fail('thread_mismatch');
    }
    return Object.freeze({ ...created, initialState: state, version, provider: start.modelProvider, homeMatched: true,
      sandbox: 'readOnly', networkAccess: false, approvalPolicy: start.approvalPolicy, instructionSources: 0 });
  }

  function match(ref) {
    if (ref?.connectionId !== identity.connectionId || ref.threadId !== identity.threadId || ref.sessionId !== identity.sessionId)
      throw fail('identity_mismatch');
  }
  async function read(ref, includeTurns) {
    match(ref);
    const observed = startedState() === 'matched';
    const result = await request('thread/read', { threadId: identity.threadId, includeTurns });
    const current = verifyThread(result?.thread);
    if (includeTurns) return current;
    return { ...current, started: startedState(), ready: observed && !stopped && !child.stdin.writableEnded };
  }

  try {
    const init = await request('initialize', {
      clientInfo: { name: 'agentteam_m2', version: '0.1.0' }, capabilities: { experimentalApi: !!local },
    });
    if (init?.codexHome !== home || init.platformOs !== 'macos' || typeof init.userAgent !== 'string' || init.userAgent.split(' ')[0] !== 'agentteam_m2/' + version)
      throw fail('initialize_mismatch');
    write({ method: 'initialized', params: {} });
    const params = local ? threadParams(cwd) : { cwd, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only' };
    if (local) checkLaunch(instance.sha, version, !!local, cwd, params);
    const created = await request('thread/start', params);
    if (local) {
      const { data } = await request('hooks/list', { threadId:identity.threadId });
      if (!Array.isArray(data) || !data.length || data.some(row =>
        [row.hooks,row.errors,row.warnings].some(list => !Array.isArray(list) || list.length))) throw fail('hooks');
      inbox = local.attach({ identity, match, read, request, stop,
        writeReply(reply, flushed) {
          if (stopped || !child.stdin.writable) throw fail('closed');
          child.stdin.write(JSON.stringify(reply) + '\n', flushed);
        } });
    }
    if (stopped) throw fail(stopped);
    return Object.freeze({
      identity, created,
      ...(inbox ? { runInbox:inbox.run, inboxControls:inbox.controls } : {}),
      get lifecycle() { return { closed: !!stopped || child.stdin.writableEnded, started: startedState() }; },
      status: ref => read(ref, false),
      probeHistory: ref => read(ref, true),
      async loaded(ref) {
        match(ref);
        const result = await request('thread/loaded/list', {});
        if (stopped) throw fail('closed');
        if (!Array.isArray(result?.data) || result.nextCursor != null || result.data.some(id => id !== identity.threadId)) {
          stop('unexpected_loaded_set');
          throw fail('unexpected_loaded_set');
        }
        return result.data.includes(identity.threadId);
      },
      async close(ref) { match(ref); return stop('closed'); },
      closed,
    });
  } catch (error) {
    const cleanup = await stop('startup_failed');
    throw Object.assign(error, { cleanup });
  }
}
