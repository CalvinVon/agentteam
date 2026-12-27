// Bind once in the trusted adapter. Export only the resulting zero-argument action to this member.
export function bindInbox(channel) {
  return async function read_my_inbox(...args) {
    if (args.length) throw new Error('unsupported_request');
    try {
      const { candidates, obligations, executable } = await channel.inbox();
      if (executable === false && Array.isArray(candidates) && Array.isArray(obligations))
        return { candidates, obligations, executable: false };
    } catch { /* Never forward controller, filesystem or native errors. */ }
    throw new Error('inbox_unavailable');
  };
}
