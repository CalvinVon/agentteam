import { createManagedCodex } from './managed-codex.mjs';

// Observation only. No project runtime, store or fallback transport.
export async function createManagedCodexHost(options) {
  const instance = await createManagedCodex(options);
  const close = () => instance.close(instance.identity);
  const host = Object.freeze({
    executionGate: () => false,
    async inspect(member, project) {
      const { sessionId, threadId, connectionId } = instance.identity;
      const matches = member?.machine === 'local' && member.harness === 'codex'
        && member.session_id === sessionId && member.thread_id === threadId && member.connection_id === connectionId
        && project?.mode === 'live' && project.parent;
      const blocked = { valid: false, terminal_valid: false, state: 'blocked', session_identity: 'unknown',
        transport: null, source: { automatic: false, missing: [] } };
      if (!matches) return { ...blocked, reason: 'managed Codex scope mismatch' };

      let current = null, error;
      const before = instance.lifecycle;
      if (!before.closed && before.started === 'matched') {
        try { current = await instance.status(instance.identity); }
        catch (failure) { error = failure.code; }
      }
      const { closed, started } = instance.lifecycle;
      const native = { created: true, started, closed, current: closed ? null : current?.state ?? null,
        ready: !closed && current?.ready === true, error };
      const reason = closed ? 'closed' : error ?? (native.ready ? 'project binding unverified' : 'start unobserved');
      return { ...blocked, native, reason: 'managed Codex ' + reason };
    },
    async send() { throw Object.assign(new Error('managed Codex observation only'), { code: 'pre_send_hold' }); },
    close,
  });
  return { instance, host };
}
