import { randomUUID } from 'node:crypto';
import { takeInboxMount } from '../runtime.mjs';
import { digest, hasSidecars, requireThat, TaskStore } from '../task-runtime/store.mjs';
import { singleTurn } from './single-turn.mjs';
import { checkCall, checkItem, inspectRequest, prompt } from './inbox-tool.mjs';

// The issuer is the only module able to mint a mount. Never accept caller-supplied
// bindings, observers or writers at a public factory.
export function consumeMount(key) {
  const launch = takeInboxMount(key);
  return { ...launch, attach:pipe => inboxTurn(launch, pipe) };
}

const kind = 'local-inbox-turn';
// Only the original private pipe observes events. Only this closure holds the original writer.
// A row records consumption (unknown by default), never permission to start or resume.
function inboxTurn(launch, { identity, match, read, request, stop, writeReply }) {
  const { server, port, attemptId, callId } = launch;
  const ready = Promise.withResolvers(), replied = Promise.withResolvers(), done = Promise.withResolvers();
  let stopping = false;
  let owner, writer, record, timer, user, initial, started, tool, result, written, completed, sealed = false;
  const turn = singleTurn({ identity, attemptId, match, read, request, stop,
    input: [{ type:'text', text:prompt, text_elements:[] }] });
  const scope = () => ({ ...identity, attemptId, callId, turnId:turn.snapshot().turnId });
  const offline = () => stop('control_offline');
  server.once('close', offline);

  function current() {
    requireThat(!sealed && writer?.db.isOpen && server.listening && server.address()?.port === port, 'stopped');
    owner.check(writer);
    requireThat(digest(writer.get(kind, attemptId)) === digest(record), 'stale_attempt');
  }
  function active() {
    requireThat(!stopping, 'stopped');
    current();
    const snap = turn.snapshot();
    requireThat(snap.state === 'running' && snap.accepted && user && snap.turnId
      && !snap.events.some(event => event.method === 'turn/completed'), 'not_running');
    return snap;
  }
  function commit(fields, verify = active) {
    writer.db.exec('BEGIN IMMEDIATE');
    try {
      verify();
      const next = { ...record, ...fields };
      writer.put(kind, attemptId, next);
      writer.db.exec('COMMIT');
      record = next;
    } catch (error) { writer.db.exec('ROLLBACK'); throw error; }
  }
  function announce() {
    if (user && turn.snapshot().state === 'running') {
      const snap = active();
      if (!record.startId) commit({ startId:snap.startId, turnId:snap.turnId, user });
      ready.resolve(true);
    }
  }
  function reserve(id, raw) {
    try {
      active();
      requireThat(record.startId && id === attemptId, 'wrong_attempt');
      const check = inspectRequest(raw, scope(), initial, result);
      const { phase, bodyHash } = check;
      requireThat(!record[phase], 'spent');
      if (phase === 'initial') {
        requireThat(!started && !tool, 'out_of_order');
        commit({ initial:{ bodyHash, effect:'unknown' } });
        initial = check.messages;
      } else {
        requireThat(written && completed && record.tool?.state === 'committed'
          && record.tool.resultHash === digest(result) && record.tool.callId === callId, 'out_of_order');
        commit({ tool_result:{ bodyHash, effect:'unknown' } });
      }
      return phase;
    } catch (error) {
      if (!stopping && error.code !== 'spent') stop(error.code ?? 'request_denied');
      throw error;
    }
  }
  function flushed() { if (written && completed) replied.resolve(true); }
  async function deliver(frame) {
    try {
      const reservation = { callId, rpc:frame.id, requestHash:digest(frame), state:'reserved' };
      commit({ tool:reservation });
      writer.db.exec('BEGIN IMMEDIATE');
      let snapshot;
      try {
        writer.db.exec('PRAGMA query_only=ON');
        active();
        requireThat(!hasSidecars(writer.path), 'snapshot_unavailable');
        snapshot = await owner.inbox();
        requireThat(!hasSidecars(writer.path), 'snapshot_unavailable');
        active();
      } finally { writer.db.exec('ROLLBACK; PRAGMA query_only=OFF'); }
      const text = JSON.stringify({ pending:snapshot.obligations.length, executable:false });
      result = { success:true, contentItems:[{ type:'inputText', text }] };
      commit({ tool:{ ...reservation, state:'committed', resultHash:digest(result) } });
      writeReply({ id:frame.id, result }, error => {
        if (error) return stop('write_failed');
        written = true;
        flushed();
      });
    } catch (error) { stop(error.code ?? 'tool_denied'); }
  }
  function observe(frame) {
    const { method, params } = frame;
    if (method.startsWith('turn/') && !('id' in frame)) {
      turn.observe(frame);
      if (method === 'turn/started') announce();
      return;
    }
    const { threadId, turnId, item } = params ?? {};
    requireThat(threadId === identity.threadId && turnId && turnId === scope().turnId, 'item_mismatch');
    if ('id' in frame) {
      active();
      requireThat(started && !tool && record.initial, 'server_request');
      checkCall(frame, scope());
      tool = deliver(frame);
      return;
    }
    if (item?.type === 'dynamicToolCall') {
      active();
      if (method === 'item/started' && !started && record.initial) {
        checkItem(item, callId);
        started = true;
      } else if (method === 'item/completed' && result && !completed) {
        checkItem(item, callId, result);
        completed = true;
        flushed();
      } else requireThat(false, 'unexpected_item');
      return;
    }
    requireThat(!item || ['userMessage','agentMessage','reasoning'].includes(item.type), 'unexpected_item');
    if (method === 'item/completed' && item?.type === 'userMessage') {
      requireThat(!user && typeof item.id === 'string' && item.id && item.content?.length === 1
        && item.content[0].type === 'text' && item.content[0].text === prompt
        && turn.snapshot().events.some(e => e.method === 'turn/started'), 'input_mismatch');
      user = item.id;
      announce();
    }
  }
  function halt() {
    if (sealed || stopping) return;
    stopping = true;
    if (!record?.tool_result || turn.snapshot().state !== 'running') {
      stop('stopped');
      return;
    }
    // Already admitted. Seal future requests first, then ask the same turn to interrupt.
    turn.interrupt(scope()).catch(() => stop('interrupt_failed'));
  }
  function close() {
    sealed = true;
    turn.close();
    server.off('close', offline);
  }
  async function run(binding) {
    let status = 'unknown';
    try {
      requireThat(!owner && !sealed, 'spent');
      match(binding.ref);
      owner = binding;
      writer = TaskStore.openExisting(binding.path);
      record = null;
      commit({ attemptId, native:binding.ref, instanceHash:binding.instanceHash,
        grant:binding.grant_id, inputHash:digest(prompt), status }, current);
      timer = setTimeout(() => stop('timeout'), 20000);
      await turn.start({ ...identity, attemptId });
      announce();
      const terminal = await turn.done;
      if (!sealed && ['completed','failed','interrupted'].includes(terminal)) {
        if (terminal === 'completed') requireThat(record.tool_result && completed && written, 'incomplete');
        if (stopping) requireThat(terminal === 'interrupted' && turn.snapshot().interruptAck, 'unknown');
        commit({ status:terminal, interrupted:stopping }, current);
        status = terminal;
      }
    } catch (error) { stop(error.code ?? 'turn_failed'); }
    finally {
      close();
      clearTimeout(timer);
      await tool;
      writer?.close();
      ready.resolve(false);
      replied.resolve(false);
      done.resolve(status);
    }
  }
  return Object.freeze({
    observe, close, run,
    beforeStart:current,
    controls:Object.freeze({ attemptId, callId, ready:ready.promise, replied:replied.promise,
      done:done.promise, reserve, stop:halt }),
  });
}
