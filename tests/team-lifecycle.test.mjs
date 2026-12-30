import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { TaskStore } from '../agentteam/offline/product/task-runtime/store.mjs';

function team(t, enabled = false) {
  const root = mkdtempSync(join(tmpdir(), 'team-lifecycle-'));
  const path = join(root, 'tasks.sqlite'), store = new TaskStore(path);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const env = { ...process.env, XDG_STATE_HOME: root, PATH: `${root}:${process.env.PATH}`,
    HERDR_TASK_PROJECT: 'project', HERDR_TASK_DB: path, HC_TERMINAL_ID: 't1' };
  const host = join(root, 'host.json');
  writeFileSync(join(root, 'hc'), `#!/usr/bin/env python3
import json, os, sys
path = os.path.join(os.environ['XDG_STATE_HOME'], 'host.json')
with open(path) as f: data = json.load(f)
cmd, *args = sys.argv[1:]
if cmd == 'server': print(json.dumps({'core': {'id':'local-core'}}))
elif cmd == 'get':
    if args[0] == 't2' and data.get('get_failed'): sys.exit(1)
    print(json.dumps(data[args[0]]))
elif cmd == 'run':
    labels = {}
    for i, arg in enumerate(args):
      if arg == '--label' and i + 1 < len(args):
        key, value = args[i + 1].split('=', 1); labels[key] = value
    data['runs'] = data.get('runs', 0) + 1
    if data.get('run_unknown'):
      with open(path, 'w') as f: json.dump(data, f)
      sys.exit(1)
    child = data['t2']
    child['labels'] = labels
    child['created_ms'] = data.get('next_created_ms', child['created_ms'])
    parent_created = data['t1']['created_ms']
    if data.get('replace_parent'): data['t1']['created_ms'] += 1
    with open(path, 'w') as f: json.dump(data, f)
    print(json.dumps({'address': 't2', 'created_ms': child['created_ms'], 'core_id': 'local-core',
      'parent': {'address': 't1', 'created_ms': parent_created}}))
elif cmd == 'kill':
    assert '--keep-children' in args and 't2' in args
    data['kills'] += 1
    if not data.get('lost'): data['t2']['state'] = 'finished'
    with open(path, 'w') as f: json.dump(data, f)
    if data.get('lost'): sys.exit(1)
    print('{}')
else: sys.exit(2)
`, { mode: 0o700 });
  const [pm, dev, qa] = ['pm', 'developer', 'tester'].map((role, i) => ({ address: `t${i+1}`, role,
    core_id: 'local-core', machine: 'local', harness: 'omp', created_ms: i ? 9000000000000+i : 10, session_id: `session-${i}` }));
  const terminals = { kills: 0 };
  let seq = 0;
  const call = (command, fields, actor = pm) => store.execute(command, { project_id: 'project', actor, operation_id: `op-${seq++}`,
    control_epoch: store.get('project', 'project')?.control_epoch ?? 0, ...fields });
  call('init', { team_id: 'team', repo: root, members: [pm, dev, qa], parent: pm, mode: 'live', source: 'user:test' });
  if (enabled) call('enable', { expected_revision: 1, source: 'user:private-test' });
  for (const member of [pm, dev, qa]) {
    const pid = 1000 + Number(member.address.slice(1));
    terminals[member.address] = { address: member.address, created_ms: member.created_ms, state: 'live', parent: member === pm ? null : 't1',
      labels: { 'herdr.space': 'one', 'herdr.tab': 'tab' }, foreground: { cwd: root, pid }, status: { app: 'omp', state: 'idle' } };
    call('native', { kind: 'session_start', native_pid: pid, source: 'user:test' }, member);
  }
  const sync = () => writeFileSync(host, JSON.stringify(terminals));
  sync();
  const invoke = (...args) => spawnSync('python3', ['scripts/team_registry.py', ...args], { env, encoding: 'utf8' });
  const run = (...args) => { const p = invoke(...args); assert.equal(p.status, 0, p.stderr); return JSON.parse(p.stdout || 'null'); };
  const prepare = (retention = 'temporary') => run('prepare', '--role', 'developer', '--retention', retention);
  const register = (retention = 'temporary') => {
    const ticket = prepare(retention);
    assert.equal(ticket.action, 'create');
    const launched = run('launch', '--role', 'developer', '--launch', ticket.launch, '--cwd', root, '--', 'omp');
    assert.equal(launched.action, 'launched');
    Object.assign(terminals, JSON.parse(readFileSync(host)));
    run('upsert', 't2', '--role', 'developer', '--launch', ticket.launch);
    return ticket.launch;
  };
  const complete = (notify = false) => {
    let task = call('create', { task_id: 'build', expected_revision: 0, goal: 'build', source: 'user:test', owner: 't2', reviewer: 't3', acceptance: ['works'], next_action: 'implement', notify_parent_result: notify });
    const step = (command, fields, actor) => task = call(command, { task_id: 'build', expected_revision: task.revision, run_id: task.current_run_id, ...fields }, actor);
    step('coverage', { coverage: 'complete', source: 'user:test' });
    step('claim', {}, dev);
    step('deliver', { version: 'v1', artifact: 'artifact:v1', check: 'ok', remaining: [] }, dev);
    step('claim', { delivery_id: store.all('delivery').find(d => d.action === 'review').delivery_id }, qa);
    step('review', { version: 'v1', result: 'pass', covered: ['works'], evidence: 'qa:v1' }, qa);
    assert.equal(task.state, 'done');
  };
  const parallel = (...args) => Promise.all([0, 1].map(async () => {
    const result = await promisify(execFile)('python3', ['scripts/team_registry.py', ...args], { env });
    return JSON.parse(result.stdout);
  }));
  return { terminals, sync, prepare, run, invoke, register, complete, store, env, call, parallel, state: () => JSON.parse(readFileSync(host)) };
}

test('only a confirmed finished retained child can reserve its own original session once', t => {
  const f = team(t);
  const resume = () => f.run('prepare', '--role', 'developer', '--harness', 'omp', '--retention', 'keep', '--resume', 't2');
  assert.equal(resume().action, 'reconcile');
  const original = f.register('keep');
  assert.equal(resume().action, 'reconcile');
  f.terminals.t2.state = 'finished';
  f.terminals.t2.created_ms++;
  f.sync();
  assert.equal(resume().action, 'reconcile');
  f.terminals.t2.created_ms--;
  f.sync();
  const ticket = resume();
  assert.equal(ticket.action, 'create');
  assert.equal(resume().action, 'reconcile');
  const records = f.run('list'), next = records.find(r => r.launch === ticket.launch);
  assert.equal(next.resumes, original);
  assert.equal(next.session_id, records.find(r => r.launch === original).session_id);
  assert.equal(f.state().runs, 1);
});

test('lost launch is reconciled on the original ticket, never duplicated or adopted from another space', t => {
  const f = team(t), ticket = f.prepare();
  assert.equal(ticket.labels['herdr.space'], 'one'); assert.equal(ticket.labels['herdr.tab'], 'tab');
  assert.equal(f.prepare().action, 'reconcile');
  assert.notEqual(f.invoke('upsert', 't2', '--role', 'developer', '--launch', ticket.launch).status, 0);
  f.run('launch', '--role', 'developer', '--launch', ticket.launch, '--cwd', f.env.XDG_STATE_HOME, '--', 'omp');
  Object.assign(f.terminals.t2.labels, ticket.labels, { 'herdr.space': 'two' }); f.sync();
  assert.notEqual(f.invoke('upsert', 't2', '--role', 'developer', '--launch', ticket.launch).status, 0);
  assert.equal(f.prepare().launch, ticket.launch);
  f.terminals.t2.labels['herdr.space'] = 'one'; f.sync();
  f.run('upsert', 't2', '--role', 'developer', '--launch', ticket.launch);
  const [member] = f.run('list');
  assert.equal(member.project_id, 'project'); assert.equal(member.session_id, 'session-1');
  assert.equal(member.creator, 't1'); assert.equal(member.delegator, 't1');
  assert.equal(f.prepare().action, 'reuse');
  f.terminals.t2.status.state = 'working'; f.sync(); assert.equal(f.prepare().action, 'wait');
  f.terminals.t2.labels['herdr.tab'] = 'other'; f.sync();
  assert.equal(f.run('list')[0].available, false); assert.equal(f.prepare().action, 'reconcile');
  f.env.HERDR_TASK_PROJECT = 'another'; assert.deepEqual(f.run('list'), []);
});

test('only an idle owned temporary session with a verified return is eligible, once', t => {
  const f = team(t), ticket = f.register();
  const release = () => f.run('release', 't2', '--launch', ticket);
  assert.equal(release().action, 'wait'); f.complete();
  f.terminals.t2.foreground.pid++; f.sync(); assert.equal(release().action, 'reconcile');
  f.terminals.t2.foreground.pid--; f.terminals.t2.status.state = 'blocked'; f.sync(); assert.equal(release().action, 'wait');
  f.terminals.t2.status.state = 'idle'; f.sync(); assert.equal(release().action, 'released');
  assert.equal(release().action, 'released'); assert.equal(f.state().kills, 1);
  assert.equal(f.store.get('task', 'build').reviews[0].version, 'v1');
});

test('simultaneous preparations reserve a single launch for the same role', async t => {
  const f = team(t);
  const results = await f.parallel('prepare', '--role', 'developer');
  assert.deepEqual(results.map(r => r.action).sort(), ['create', 'reconcile']);
  assert.equal(results[0].launch, results[1].launch);
});

test('unknown hc run receipt is recorded and cannot be retried', t => {
  const f = team(t), ticket = f.prepare();
  f.terminals.run_unknown = true; f.sync();
  assert.notEqual(f.invoke('launch', '--role', 'developer', '--launch', ticket.launch, '--cwd', f.env.XDG_STATE_HOME, '--', 'omp').status, 0);
  assert.notEqual(f.invoke('launch', '--role', 'developer', '--launch', ticket.launch, '--cwd', f.env.XDG_STATE_HOME, '--', 'omp').status, 0);
  assert.equal(f.state().runs, 1);
  assert.equal(f.prepare().action, 'reconcile');
});

test('a paused project, a new epoch or a different foreground invalidates a prepared launch before host contact', t => {
  for (const change of ['paused','epoch','pid','restarted','missing_db']) {
    const f = team(t), ticket = f.prepare();
    if (change === 'pid' || change === 'restarted') {
      const native_pid = ++f.terminals.t1.foreground.pid; f.sync();
      if (change === 'restarted') f.call('native', { kind: 'session_start', native_pid, source: 'fixture:restarted' });
    }
    else if (change === 'missing_db') delete f.env.HERDR_TASK_DB;
    else {
      f.call('pause', { expected_revision: 1, source: 'user:pause' });
      if (change === 'epoch') f.call('resume', { expected_revision: 2, source: 'user:resume' });
    }
    assert.notEqual(f.invoke('launch', '--role', 'developer', '--launch', ticket.launch, '--cwd', f.env.XDG_STATE_HOME, '--', 'omp').status, 0);
    assert.equal(f.state().runs, undefined);
  }
});

test('old terminals, address collisions and failed child observation preserve a readable single-use ticket', t => {
  for (const failure of ['older', 'after_prepare', 'replace_parent', 'get_failed', 'released', 'registered']) {
    const f = team(t);
    if (failure === 'released') {
      const first = f.register(); f.complete();
      assert.equal(f.run('release', 't2', '--launch', first).action, 'released');
      Object.assign(f.terminals, f.state()); f.terminals.t2.state = 'live'; f.terminals.next_created_ms = f.terminals.t2.created_ms + 1;
    }
    if (failure === 'registered') f.run('upsert', 't2', '--role', 'developer', '--tools', 'read');
    const ticket = f.run('prepare', '--role', 'developer', '--retention', 'temporary', '--tools', 'write');
    assert.equal(ticket.action, 'create');
    if (failure === 'older') f.terminals.next_created_ms = 10;
    if (failure === 'after_prepare') f.terminals.next_created_ms = f.run('list')[0].created_ms + 1;
    if (failure === 'replace_parent') f.terminals.replace_parent = true;
    if (failure === 'get_failed') f.terminals.get_failed = true;
    f.sync();
    const launch = () => f.invoke('launch', '--role', 'developer', '--launch', ticket.launch, '--cwd', f.env.XDG_STATE_HOME, '--', 'omp');
    assert.notEqual(launch().status, 0);
    assert.notEqual(launch().status, 0);
    const records = f.run('list'), pending = records.find(r => r.launch === ticket.launch);
    assert.equal(pending.launch_state, 'unknown'); assert.equal(pending.launch_receipt.address, 't2');
    assert.equal(pending.address, `pending:${ticket.launch}`);
    if (failure === 'after_prepare') assert.ok(pending.launch_started_ms > pending.launch_receipt.created_ms);
    if (failure === 'released') assert.equal(records.find(r => r.address === 't2').phase, 'released');
    if (failure === 'registered') assert.equal(records.find(r => r.address === 't2').creator, null);
    assert.equal(f.state().runs, failure === 'released' ? 2 : 1);
    assert.notEqual(f.invoke('release', 't2', '--launch', ticket.launch).status, 0);
    assert.equal(f.state().kills, failure === 'released' ? 1 : 0);
  }
});

test('host acceptance does not count as parent consumption, concurrent release closes once', async t => {
  const f = team(t, true), ticket = f.register(); f.complete(true);
  const notice = f.store.all('delivery').find(d => d.action === 'parent_result');
  assert.equal(f.store.dispatchUpdate(notice.delivery_id, 'dispatching').attempt, 1);
  f.store.dispatchUpdate(notice.delivery_id, 'host_accepted', { source: 'isolated:test', delivery_id: notice.delivery_id });
  assert.equal(f.run('release', 't2', '--launch', ticket).action, 'wait');
  const fields = { native_session_id: 'session-0', native_pid: f.terminals.t1.foreground.pid, source: 'user:test',
    task_id: 'build', expected_revision: notice.revision, delivery_id: notice.delivery_id, review_event_id: notice.event_id, version: 'v1' };
  assert.throws(() => f.call('result-confirm', { ...fields, version: 'other' }), { code: 'result_delivery' });
  assert.equal(f.call('result-confirm', fields).state, 'fulfilled');
  const results = await f.parallel('release', 't2', '--launch', ticket);
  assert.deepEqual(results.map(r => r.action), ['released', 'released']);
  assert.equal(f.state().kills, 1);
});

test('harness and declared capabilities must fit the proposed use, changed context cannot be recycled', t => {
  const f = team(t);
  f.run('upsert', 't2', '--role', 'developer', '--tools', 'read', '--permissions', 'readonly');
  f.terminals.t2.status.state = 'done'; f.sync();
  const candidate = (...extra) => f.run('prepare', '--role', 'developer', ...extra).action;
  assert.equal(candidate('--harness', 'omp', '--tools', 'read', '--permissions', 'readonly'), 'reuse');
  f.terminals.t2.foreground.cwd = '/another'; f.sync();
  assert.equal(candidate(), 'reconcile');
  f.terminals.t2.foreground.cwd = f.terminals.t1.foreground.cwd; f.sync();
  assert.equal(candidate('--harness', 'codex'), 'create');
});

test('a temporary launch cannot be attached to an older session with copied labels', t => {
  const f = team(t), ticket = f.prepare();
  f.run('launch', '--role', 'developer', '--launch', ticket.launch, '--cwd', f.env.XDG_STATE_HOME, '--', 'omp');
  f.terminals.t2.created_ms = 5; f.sync();
  const project = f.store.get('project', 'project');
  project.members[1].created_ms = 5; f.store.put('project', 'project', project);
  const binding = f.store.get('native', 'project:t2');
  binding.member.created_ms = 5; f.store.put('native', 'project:t2', binding);
  assert.notEqual(f.invoke('upsert', 't2', '--role', 'developer', '--launch', ticket.launch).status, 0);
  assert.equal(f.prepare().action, 'reconcile');
});

test('unconsumed result and unknown delivery block release and relaunch', t => {
  const f = team(t), ticket = f.register(); f.complete(true);
  const release = () => f.run('release', 't2', '--launch', ticket);
  assert.equal(release().action, 'wait');
  const notice = f.store.all('delivery').find(d => d.action === 'parent_result');
  f.store.put('delivery', notice.delivery_id, { ...notice, state: 'unknown' });
  assert.equal(release().action, 'reconcile'); assert.equal(f.prepare().action, 'reconcile');
  assert.equal(f.state().kills, 0);
});

test('a new unconfirmed operation or another assignment blocks a previously eligible release', t => {
  const f = team(t), ticket = f.register(); f.complete();
  const release = () => f.run('release', 't2', '--launch', ticket);
  const task = f.store.get('task', 'build');
  task.runs[0].last_operation = { outcome: 'unknown', operation_ref: 'original' };
  f.store.put('task', task.task_id, task);
  assert.equal(f.prepare().action, 'reconcile'); assert.equal(release().action, 'reconcile');
  task.runs[0].last_operation.outcome = 'confirmed';
  f.store.put('task', task.task_id, task);
  f.store.execute('create', { project_id: 'project', operation_id: 'next', actor: f.store.get('project', 'project').parent,
    control_epoch: 0, task_id: 'another', expected_revision: 0, goal: 'another', source: 'user:test',
    owner: 't2', reviewer: 't3', acceptance: ['ready'], next_action: 'implement' });
  assert.equal(release().action, 'wait'); assert.equal(f.state().kills, 0);
});

test('an obligation under the same parent in another project blocks release', t => {
  const f = team(t), ticket = f.register(); f.complete();
  const release = () => f.run('release', 't2', '--launch', ticket);
  const project = f.store.get('project', 'project');
  f.store.execute('init', { project_id: 'other', actor: project.parent, operation_id: 'other-init',
    control_epoch: 0, team_id: 'other-team', repo: project.repo, members: project.members, parent: project.parent,
    mode: 'live', source: 'user:test' });
  for (const member of project.members) {
    f.store.execute('native', { project_id: 'other', actor: member, operation_id: `other-native-${member.address}`,
      control_epoch: 0, kind: 'session_start', native_pid: 2000 + Number(member.address.slice(1)), source: 'user:test' });
  }
  f.store.execute('create', { project_id: 'other', actor: project.parent, operation_id: 'other-task', control_epoch: 0,
    task_id: 'other-build', expected_revision: 0, goal: 'other', source: 'user:test', owner: 't2', reviewer: 't3',
    acceptance: ['works'], next_action: 'implement' });
  assert.equal(release().action, 'reconcile');
  assert.equal(f.state().kills, 0);
});

test('stale parent, wrong launch, changed child creation or another workspace cannot close a session', t => {
  const f = team(t), ticket = f.register(); f.complete();
  assert.notEqual(f.invoke('release', 't2', '--launch', 'other').status, 0);
  f.terminals.t1.created_ms++; f.sync();
  assert.notEqual(f.invoke('release', 't2', '--launch', ticket).status, 0);
  f.terminals.t1.created_ms--; f.terminals.t2.created_ms++; f.sync();
  assert.equal(f.run('release', 't2', '--launch', ticket).action, 'reconcile');
  f.terminals.t2.created_ms--; f.terminals.t2.labels['herdr.space'] = 'other'; f.sync();
  assert.equal(f.run('release', 't2', '--launch', ticket).action, 'reconcile');
  assert.equal(f.state().kills, 0);
});

test('lost close acknowledgement stays on the original launch without retry', t => {
  const f = team(t), ticket = f.register(); f.complete(); f.terminals.lost = true; f.sync();
  assert.equal(f.run('release', 't2', '--launch', ticket).action, 'reconcile');
  assert.equal(f.run('release', 't2', '--launch', ticket).action, 'reconcile');
  assert.equal(f.prepare().action, 'reconcile'); assert.equal(f.state().kills, 1);
});

for (const retention of ['keep', 'stage', 'joined']) test(`protect ${retention} members even after delivery`, t => {
  const f = team(t);
  let ticket = 'arbitrary';
  if (retention === 'joined') f.run('upsert', 't2', '--role', 'developer');
  else ticket = f.register(retention);
  f.complete();
  assert.notEqual(f.invoke('upsert', 't2', '--role', 'developer', '--retention', 'temporary').status, 0);
  assert.notEqual(f.invoke('release', 't2', '--launch', ticket).status, 0);
  assert.equal(f.state().kills, 0);
});
