#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { watch } from 'node:fs';
import { dirname } from 'node:path';
import { TaskStore, requireThat, digest, sameIdentity } from './store.mjs';
import { CoreHost, deliveryMessage } from './hosts.mjs';

// The existing Python prerequisite supplies an OS lock; exit releases it, never steal by age.
export async function dispatcherLock(path) {
  const child = spawn('python3', ['-u', '-c', 'import fcntl,os,sys\nf=os.open(sys.argv[1],os.O_CREAT|os.O_RDWR,0o600)\nfcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)\nprint("locked",flush=True)\nsys.stdin.buffer.read()\n', path + '.dispatcher.lock'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let error = '';
  child.stderr.on('data', data => { error += data; });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdout.once('data', () => resolve());
    child.once('exit', code => reject(new Error(`dispatcher_lock: ${code} ${error}`)));
  });
  return () => new Promise(resolve => { child.once('exit', resolve); child.stdin.end(); });
}

export async function dispatch(store, host, project_id) {
  const results = [];
  for (const d of store.all('delivery').filter(d => d.project_id === project_id)
    .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0) || a.delivery_id.localeCompare(b.delivery_id))) {
    if (d.state === 'dispatching') { results.push(store.dispatchUpdate(d.delivery_id, 'unknown', { reason: 'dispatcher restarted during send' })); continue; }
    if (d.state === 'claimed' && host.reconcileManaged) {
      const result = await host.reconcileManaged(d);
      if (result) results.push(result);
      continue;
    }
    if (d.state !== 'queued' || d.category !== 'necessary') continue;
    const p = store.get('project', project_id);
    const task = store.get('task', d.task_id);
    if (task?.active_swarm || task?.delegation) continue;
    const resultNotice = d.action === 'parent_result';
    if (resultNotice ? !store.resultNoticeCurrent(d, task, p)
      : d.revision !== task.revision || d.control_epoch !== p.control_epoch || ['done', 'cancelled'].includes(task.state)) {
      store.dispatchUpdate(d.delivery_id, 'dispatching');
      continue;
    }
    if (!p.enabled || p.paused || !store.taskHandoff(p, task, d)) continue;
    if (['review', 'repair', 'dependency', 'dependency_resolved', 'coordinate_work', 'graph_input'].includes(d.action)
      && store.all('task').some(other => other.runs.some(run =>
      sameIdentity(run.member, d.recipient) && (run.state === 'running' || store.unsettledReason(run))))) continue;
    if (d.action === 'continue') {
      const reason = store.continuationHold(p, store.get('task', d.task_id));
      if (reason) { results.push(store.dispatchUpdate(d.delivery_id, 'held', { reason })); continue; }
    }
    if (d.action === 'continue' && !(typeof host.executionGate === 'function' ? host.executionGate(d.recipient, p) : host.executionGate)) {
      results.push(store.dispatchUpdate(d.delivery_id, 'held', { reason: 'No verified host business-tool execution gate; reconciliation required' })); continue;
    }
    let observed;
    try { observed = await host.inspect(d.recipient, p); }
    catch (error) {
      if (store.get('delivery', d.delivery_id)?.state === 'queued') results.push(store.dispatchUpdate(d.delivery_id, 'held', { reason: error.message }));
      continue;
    }
    // The recipient may have claimed the queued handoff while the host was being inspected.
    if (store.get('delivery', d.delivery_id)?.state !== 'queued') continue;
    if (!observed.valid || ['blocked', 'unknown', 'error'].includes(observed.state)) {
      results.push(store.dispatchUpdate(d.delivery_id, 'held', observed)); continue;
    }
    const rpc = observed.transport === 'rpc' || !!store.rpcBinding(p, d.recipient);
    if (rpc && (observed.transport !== 'rpc' || !host.sendManaged || !['continue', 'reconcile', 'dependency_resolved'].includes(d.action))) {
      results.push(store.dispatchUpdate(d.delivery_id, 'held', { reason: `${d.action} managed RPC is unsupported; original intent retained, no pipe or Core send` }));
      continue;
    }
    if (observed.state !== 'idle' && !(observed.state === 'done' && host.canSendDone?.(d.recipient, p, observed))) continue;
    if (!resultNotice) {
      try { store.reserveTask(task, d.delivery_id); }
      catch (error) { if (error.code === 'resource_conflict') continue; throw error; }
    }
    const claimed = store.dispatchUpdate(d.delivery_id, 'dispatching');
    if (claimed.state !== 'dispatching') { results.push(claimed); continue; }
    try {
      if (rpc) {
        results.push(await host.sendManaged(claimed));
      } else {
        const receipt = await host.send(claimed, deliveryMessage(claimed), observed);
        if (resultNotice && receipt.outcome === 'not_sent') {
          results.push(store.dispatchUpdate(d.delivery_id, 'failed', { ...receipt, observation: observed.source }));
        } else {
          requireThat(Number.isSafeInteger(receipt.turn) && (receipt.delivery_id === undefined || receipt.delivery_id === d.delivery_id), 'unknown_receipt');
          results.push(store.dispatchUpdate(d.delivery_id, 'host_accepted', { ...receipt, delivery_id: d.delivery_id, observation: observed.source }));
        }
      }
    } catch (error) {
      const current = store.get('delivery', d.delivery_id);
      if (current.state === 'claimed' && current.transport === 'rpc') {
        const reconciled = await host.reconcileManaged?.(current);
        results.push(reconciled ?? { ...current, error: error.message });
      } else if (current.state === 'dispatching') {
        const held = error.code === 'pre_send_hold';
        results.push(store.dispatchUpdate(d.delivery_id, held ? 'held' : 'unknown', { reason: error.message, observation: observed.source,
          ...(held && resultNotice ? { delivery_id: d.delivery_id, outcome: 'not_sent', source: 'host:pre_send_hold' } : {}) }));
      } else results.push(current);
    }
  }
  return results;
}

export async function watchProject(store, host, project_id, database) {
  const project = store.get('project', project_id);
  requireThat(project?.mode === 'live', 'unsupported', 'offline projects never subscribe to real hosts');
  let stream, reader, closed = false, chain = Promise.resolve(), deadlineTimer, scheduledDeadline;
  const dataVersion = store.db.prepare('PRAGMA data_version');
  let reconciledVersion = dataVersion.get().data_version, versionPending = false;
  const subscriptions = store.get('health', project_id) ?? { reconnects: 0 };
  const dispatchPending = async trigger => {
    const results = await dispatch(store, host, project_id);
    if (results.length) console.log(JSON.stringify({ kind: 'outbox-dispatch', trigger,
      deliveries: results.map(d => ({ delivery_id: d.delivery_id, action: d.action, state: d.state, run_id: d.run_id })) }));
  };
  const scheduleDeadline = () => {
    if (closed) return;
    const next = store.nextDeadline(project_id);
    if (deadlineTimer && next === scheduledDeadline) return;
    clearTimeout(deadlineTimer); deadlineTimer = undefined; scheduledDeadline = next;
    if (next === null) return;
    const timer = setTimeout(() => {
      if (deadlineTimer !== timer) return;
      deadlineTimer = undefined; scheduledDeadline = undefined;
      enqueue(async () => {
        const actions = store.expireWaits(project_id);
        if (actions.length) console.log(JSON.stringify({ kind: 'deadline-actions', actions }));
        await dispatchPending('deadline');
        scheduleDeadline();
      });
    }, Math.min(2 ** 31 - 1, Math.max(0, next - Date.now())));
    deadlineTimer = timer;
  };
  const reconcile = async kind => {
    for (const task of store.all('task').filter(t => t.project_id === project_id && !['done', 'cancelled', 'review'].includes(t.state))) {
      if (task.state === 'waiting') {
        const p = store.get('project', project_id);
        for (const d of task.dependencies.filter(item => item.state === 'waiting')) {
          const provider = p.members.find(m => m.address === d.provider);
          let reason = 'identity_changed';
          if (provider) {
            try { const observation = await host.inspect(provider, p); reason = observation.valid ? null : 'provider_unavailable'; }
            catch { reason = 'source_unavailable'; }
          }
          store.observeProvider(p, task, d, reason);
        }
        continue;
      }
      const run = task.runs.find(r => r.run_id === task.current_run_id);
      if (!run || run.state !== 'running' || run.end_reason) continue;
      const p = store.get('project', project_id);
      const observed = await host.inspect(run.member, p);
      if (observed.state === 'working' || observed.valid && observed.source.native_session && kind !== 'missed') continue;
      store.execute('end', { project_id, task_id: task.task_id, actor: p.parent, operation_id: digest([run.run_id, observed.source, kind]),
        expected_revision: task.revision, control_epoch: p.control_epoch, run_id: run.run_id, reason: 'unknown', native: false,
        event_kind: kind, source: `core:${observed.source.core_id}:${observed.source.turn}`, host_state: observed.state });
    }
    await dispatchPending(kind);
  };
  const enqueue = fn => {
    if (closed) return;
    chain = chain.then(() => closed ? undefined : fn()).catch(error => {
      subscriptions.error = error.message; store.put('health', project_id, subscriptions); console.error(error.message);
    });
  };
  const subscribe = () => {
    subscriptions.generation = (subscriptions.generation ?? 0) + 1;
    store.put('health', project_id, subscriptions);
    stream = spawn('hc', ['events', '--children-of', project.parent.address], { stdio: ['ignore', 'pipe', 'pipe'] });
    reader = createInterface({ input: stream.stdout }); stream.stderr.resume();
    reader.on('line', line => {
      if (line.length > 1024 * 1024) return;
      let event; try { event = JSON.parse(line); } catch { return; }
      const kind = event.type ?? event.kind ?? event.event;
      if (['heartbeat', 'title'].includes(kind)) return;
      if (kind === 'missed') {
        subscriptions.coverage = 'unknown';
        store.put('health', project_id, subscriptions);
      }
      enqueue(() => reconcile(kind === 'missed' ? 'missed' : 'core-observation'));
    });
    stream.on('error', error => { subscriptions.error = error.message; store.put('health', project_id, subscriptions); });
    stream.on('close', () => {
      reader.close();
      if (closed) return;
      subscriptions.reconnects++; subscriptions.coverage = 'unknown';
      store.put('health', project_id, subscriptions);
      if (subscriptions.reconnects <= 2) subscribe();
      else console.error('Core subscription unavailable: service owner must explicitly recover; no more reconnects');
    });
  };
  const watcher = watch(dirname(database), (_, file) => {
    if (file?.startsWith(database.split('/').at(-1))) enqueue(async () => {
      scheduleDeadline();
      await dispatchPending(file.includes('.wake-') ? 'rpc-settlement' : 'database');
    });
  });
  await reconcile('restart'); scheduleDeadline(); subscribe();
  const versionTimer = setInterval(() => {
    if (closed || versionPending) return;
    versionPending = true;
    enqueue(() => {
      try {
        // File notifications can be lost; sample before reading deadlines so a later commit remains detectable.
        const version = dataVersion.get().data_version;
        if (version !== reconciledVersion) { scheduleDeadline(); reconciledVersion = version; }
      } finally { versionPending = false; }
    });
  }, 250);
  console.log('task-runtime ready; Core-only events reconcile, never infer natural completion');
  await new Promise(resolve => {
    const stop = () => { closed = true; clearTimeout(deadlineTimer); clearInterval(versionTimer); watcher.close(); reader?.close(); stream?.kill(); resolve(); };
    process.once('SIGTERM', stop); process.once('SIGINT', stop);
  });
  await chain;
}

if (import.meta.main) {
  const [path, project_id, ...options] = process.argv.slice(2);
  let store, release, host;
  try {
    requireThat(path && project_id, 'invalid', 'Usage: node task-runtime/runner.mjs DATABASE PROJECT_ID');
    store = new TaskStore(path); release = await dispatcherLock(path);
    const rpcIndex = options.indexOf('--rpc');
    requireThat(options.every((option, index) => option === '--watch' || index === rpcIndex && option === '--rpc'
      || rpcIndex >= 0 && [rpcIndex + 1, rpcIndex + 2].includes(index)) && (rpcIndex < 0 || options[rpcIndex + 2]), 'invalid', 'Usage: runner.mjs DATABASE PROJECT [--watch] [--rpc MEMBER SESSION_FILE]');
    const managed = await import('./managed-rpc.mjs');
    host = rpcIndex < 0 ? new managed.ManagedRpcHost(store) : await managed.startManagedRpc(store, project_id, options[rpcIndex + 1], options[rpcIndex + 2]);
    console.log(JSON.stringify(await dispatch(store, host, project_id)));
    if (options.includes('--watch')) await watchProject(store, host, project_id, path);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
  finally { await host?.close?.(); store?.close(); if (release) await release(); }
}
