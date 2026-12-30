import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { TaskStore, digest } from '../store.mjs';

const runner = fileURLToPath(new URL('../runner.mjs', import.meta.url));

function fixture(t) {
  const root = process.env.TC58_EVIDENCE_DIR ? resolve(process.env.TC58_EVIDENCE_DIR) : tmpdir();
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'tc58-'));
  const path = join(dir, 'tasks.sqlite'), store = new TaskStore(path);
  // These identities belong only to this isolated test database, never a live team.
  const [pm, dev, qa] = ['pm', 'developer', 'tester'].map((role, index) => ({ role,
    core_id: 'tc58-test', machine: 'local', address: `tc58-test-${role}`, created_ms: index + 1,
    harness: 'omp', session_id: `tc58-test-session-${role}` }));
  let sequence = 0;
  const children = [];
  const call = (command, fields = {}, actor = dev) => store.execute(command, {
    project_id: 'tc58-test', operation_id: `test-${sequence++}`, actor,
    control_epoch: store.get('project', 'tc58-test')?.control_epoch ?? 0, ...fields });
  call('init', { team_id: 'tc58-test', repo: dir, parent: pm, members: [pm, dev, qa],
    mode: 'live', source: 'test:isolated deadline scheduler' }, pm);
  call('create', { task_id: 'task', expected_revision: 0, goal: 'Wait without waking business work',
    source: 'test:TC58', acceptance: ['one named deadline action'], owner: dev.address,
    reviewer: qa.address, resources: ['scratch'], next_action: 'Wait for provider' });
  const task = () => store.get('task', 'task');
  const wait = (id, deadline) => call('wait', { task_id: 'task', expected_revision: task().revision,
    dependency_id: id, provider: pm.address, condition: `Evidence for ${id}`, version: 'v1',
    request: `Provide ${id}`, deadline });
  const satisfy = id => call('satisfy', { task_id: 'task', expected_revision: task().revision,
    dependency_id: id, version: 'v1', evidence: `test:verified ${id}`, next_action: 'Use verified evidence' }, pm);
  const deadlines = () => store.events().filter(event => event.kind === 'deadline');
  const receipt = () => ({ at: Date.now(), task: task(), project: store.get('project', 'tc58-test'),
    deadlines: deadlines(), deliveries: store.all('delivery'), reservations: store.all('reservation') });
  t.after(async () => {
    for (const child of children) await child.stop();
    if (process.env.TC58_EVIDENCE_DIR) writeFileSync(join(dir, 'result.json'), JSON.stringify(receipt(), null, 2));
    store.close();
    if (!process.env.TC58_EVIDENCE_DIR) rmSync(dir, { recursive: true, force: true });
  });
  async function start({ notifications = true, segments = false } = {}) {
    const args = [];
    if (!notifications || segments) {
      const preload = join(dir, 'notification-boundary.mjs');
      writeFileSync(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
${!notifications ? 'fs.watch = () => ({ close() {} }); syncBuiltinESMExports();' : ''}
${segments ? `const original = globalThis.setTimeout;
let count = 0;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms === 2 ** 31 - 1) { console.log('long-deadline-segment:' + ++count); return original(fn, 30, ...args); }
  return original(fn, ms, ...args);
};` : ''}
`);
      args.push('--import', preload);
    }
    args.push(runner, path, 'tc58-test', '--watch');
    const child = spawn(process.execPath, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const exited = once(child, 'exit');
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      const timeout = setTimeout(() => child.kill('SIGKILL'), 1500);
      const result = await exited;
      clearTimeout(timeout);
      assert.deepEqual(result, [0, null], stderr);
      t.diagnostic(JSON.stringify({ command: [process.execPath, ...args], stdout, stderr }));
    };
    children.push({ stop });
    await until(() => stdout.includes('task-runtime ready'), 2500, () => stderr || stdout);
    t.diagnostic(JSON.stringify({ ready_at: Date.now(), database: path, notifications }));
    return { stop, output: () => stdout };
  }
  const assertDeadline = (id, at) => {
    const dependency = task().dependencies.find(item => item.id === id);
    assert.equal(dependency.deadline_handled, true);
    const events = deadlines().filter(event => event.source === `deadline:${id}:${at}`);
    assert.equal(events.length, 1);
    assert.equal(events[0].event_id, digest(['tc58-test', 'task', id, at]));
    assert.equal(task().deadline_action.owner, pm.address);
    assert.ok(task().deadline_action.at >= at);
    assert.equal(task().state, 'waiting');
    assert.equal(store.get('project', 'tc58-test').enabled, false);
    assert.ok(store.all('delivery').every(item => !['dispatching', 'host_accepted', 'unknown'].includes(item.state)));
    assert.equal(task().runs.some(run => run.purpose === 'dependency'), false);
  };
  return { store, pm, dev, call, task, wait, satisfy, deadlines, start, assertDeadline };
}

async function until(predicate, timeout = 1500, detail = () => '') {
  const end = Date.now() + timeout;
  while (!predicate() && Date.now() < end) await delay(20);
  assert.ok(predicate(), `condition not observed: ${detail()}`);
}

for (const notifications of [true, false]) {
  test(`TC58 runner advances a later deadline after ordinary cross-connection wait (notifications=${notifications})`, async t => {
    const f = fixture(t), later = Date.now() + 4000;
    f.wait('later', later);
    const child = await f.start({ notifications });
    const earlier = Date.now() + 350;
    f.wait('earlier', earlier);
    t.diagnostic(JSON.stringify({ committed_at: Date.now(), earlier, later }));
    await until(() => f.deadlines().length === 1);
    assert.ok(Date.now() < later);
    f.assertDeadline('earlier', earlier);
    assert.deepEqual(f.task().dependencies.map(item => item.state), ['waiting', 'waiting']);
    assert.equal(f.task().dependencies[0].deadline_handled, false);
    await child.stop();
  });
}

test('TC58 runner replaces a removed nearest deadline and clears all removed deadlines', async t => {
  const f = fixture(t);
  await f.start({ notifications: false });
  const first = Date.now() + 450, second = first + 450;
  f.wait('first', first); f.wait('second', second); f.wait('no-deadline');
  await delay(300);
  f.satisfy('first');
  await until(() => Date.now() > first + 100);
  assert.equal(f.deadlines().length, 0);
  await until(() => f.deadlines().length === 1);
  f.assertDeadline('second', second);
  const removed = Date.now() + 450;
  f.wait('removed', removed);
  await delay(300);
  f.satisfy('removed'); f.satisfy('no-deadline');
  assert.equal(f.store.nextDeadline('tc58-test'), null);
  await until(() => Date.now() > removed + 300);
  assert.equal(f.deadlines().length, 1);
  assert.equal(f.task().dependencies.find(item => item.id === 'removed').deadline_handled, false);
});

test('TC58 paused runner records the deadline without releasing unknown execution or resources', async t => {
  const f = fixture(t);
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'test:isolated native boundary' });
  f.call('coverage', { task_id: 'task', expected_revision: f.task().revision,
    coverage: 'complete', source: 'test:verified input' }, f.pm);
  f.call('claim', { task_id: 'task', expected_revision: f.task().revision });
  f.call('operation', { task_id: 'task', expected_revision: f.task().revision, run_id: f.task().current_run_id,
    operation_ref: 'unknown-effect', outcome: 'unknown', evidence: 'test:unresolved effect' });
  const at = Date.now() + 650;
  f.wait('paused', at);
  f.call('pause', { expected_revision: f.store.get('project', 'tc58-test').revision, source: 'test:preserve pause' }, f.pm);
  const before = { runs: f.task().runs, reservation: f.store.all('reservation'), project: f.store.get('project', 'tc58-test') };
  await f.start({ notifications: false });
  await until(() => f.deadlines().length === 1);
  f.assertDeadline('paused', at);
  assert.deepEqual(f.task().runs, before.runs);
  assert.deepEqual(f.store.all('reservation'), before.reservation);
  assert.equal(before.reservation[0].active, true);
  assert.deepEqual(f.store.get('project', 'tc58-test'), before.project);
});

test('TC58 runner restores the nearest deadline and deduplicates restart and repeated commits', async t => {
  const f = fixture(t), at = Date.now() + 1000;
  f.wait('restart', at);
  const first = await f.start();
  await first.stop();
  const second = await f.start();
  await until(() => f.deadlines().length === 1);
  f.assertDeadline('restart', at);
  await second.stop();
  await f.start();
  f.wait('repeat-1'); f.wait('repeat-2');
  await delay(350);
  f.assertDeadline('restart', at);
  assert.equal(f.deadlines().length, 1);
});

test('TC58 long deadline segments rearm without producing an early deadline action', async t => {
  const f = fixture(t);
  f.wait('long', Date.now() + 2 ** 31 + 10000);
  const child = await f.start({ notifications: false, segments: true });
  await until(() => child.output().includes('long-deadline-segment:3'));
  assert.equal(f.deadlines().length, 0);
  assert.equal(f.task().dependencies[0].deadline_handled, false);
});
