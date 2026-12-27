import { verifyRuntime } from './version.mjs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { serveMemberInbox } from './task-runtime/member-inbox.mjs';
import { requireThat } from './task-runtime/store.mjs';
import { checkFiles } from './project.mjs';

// Only the issuer's private IPC supplies this descriptor. stdin carries no registration messages.
async function connect({ instance, project_id, grant_id }) {
  verifyRuntime();
  const { root, path } = checkFiles(instance);
  requireThat(instance.issuer === process.ppid && instance.projectId === project_id, 'binding_invalid');
  const cli = fork(new URL('./task-runtime/cli.mjs', import.meta.url), ['join-created', '--db', path],
    { silent: true, cwd: root, env: { HOME: root, TMPDIR: root }, execArgv: ['--no-warnings'], timeout: 5000 });
  const done = once(cli, 'close');
  let body = '';
  cli.stdout.setEncoding('utf8').on('data', chunk => body += chunk);
  cli.stderr.resume();
  cli.stdin.on('error', () => cli.kill());
  cli.stdin.end(JSON.stringify({ project_id, grant_id }));
  cli.send(instance);
  const [code] = await done;
  requireThat(code === 0 && JSON.parse(body).state === 'connected', 'seat_transition_failed');
  return path;
}

if (import.meta.main && process.connected) {
  process.once('disconnect', () => process.stdin.destroy());
  const [seat] = await once(process, 'message');
  const path = await connect(seat);
  if (process.connected) {
    const stop = serveMemberInbox(process.stdin, process.stdout, { ...seat, path });
    process.once('disconnect', stop);
    process.send('connected');
  }
}
