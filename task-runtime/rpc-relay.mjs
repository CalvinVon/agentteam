#!/usr/bin/env node
import { createServer } from 'node:net';
import { mkdtempSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { TaskStore, requireThat, sameIdentity } from './store.mjs';
import { startManagedRpc } from './managed-rpc.mjs';

// 请求处理与 socket 生命周期分开，使私有测试可核真实准入而不启动服务。
export async function handleManagedRequest(store, host, project_id, address, endpoint, request) {
  const rpc = host.receipts.get(address);
  requireThat(rpc && request.token === endpoint.token && ['state', 'dispatch'].includes(request.command)
    && Object.keys(request).every(key => ['token', 'command', 'delivery_id'].includes(key)), 'pre_send_hold', 'Invalid relay request');
  const current = store.rpcBinding(store.get('project', project_id), rpc.actor);
  requireThat(!rpc.closed && current?.rpc_pid === rpc.child.pid && current.relay_pid === process.pid
    && current.endpoint?.token === endpoint.token && current.endpoint.path === endpoint.path
    && sameIdentity(current.member, rpc.actor), 'pre_send_hold', 'Relay binding changed');
  if (request.command === 'state') return rpc.active ? { busy: true } : rpc.readState();
  const delivery = store.get('delivery', request.delivery_id);
  requireThat(delivery?.project_id === project_id && sameIdentity(delivery.recipient, rpc.actor)
    && ['continue', 'reconcile', 'dependency_resolved'].includes(delivery.action), 'pre_send_hold', 'Delivery is outside this relay');
  if (delivery.state !== 'dispatching') return { ...delivery, no_send: true };
  return host.sendManaged(delivery);
}

// No task selection or prompt text enters this socket: only the original outbox ID.
export async function serveManagedRpc(store, host, project_id, address) {
  const rpc = host.receipts.get(address), project = store.get('project', project_id);
  const binding = rpc && store.rpcBinding(project, rpc.actor);
  requireThat((binding?.no_tools || binding?.managed_tool) && binding.relay_pid === process.pid && binding.rpc_pid === rpc.child.pid, 'native_identity');
  const directory = mkdtempSync(join(tmpdir(), 'herdr-rpc-'));
  const endpoint = { path: join(directory, 'relay.sock'), token: randomBytes(32).toString('hex') };
  const sockets = new Set(), jobs = new Set();
  let closing = false;
  const server = createServer(socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.on('error', () => {});
    socket.setEncoding('utf8'); socket.setTimeout(40000, () => socket.destroy());
    let body = '', handled = false;
    socket.on('data', chunk => {
      if (handled) return;
      body += chunk;
      if (Buffer.byteLength(body) > 65536) { handled = true; socket.destroy(); return; }
      const newline = body.indexOf('\n'); if (newline < 0) return;
      handled = true;
      const job = (async () => {
        requireThat(!closing, 'pre_send_hold', 'Relay is closing');
        return handleManagedRequest(store, host, project_id, address, endpoint, JSON.parse(body.slice(0, newline)));
      })();
      jobs.add(job);
      job.then(result => socket.end(JSON.stringify({ result }) + '\n'), error => socket.end(JSON.stringify({ error: {
        code: error.code ?? 'relay_unknown', message: error.message } }) + '\n')).finally(() => jobs.delete(job));
    });
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint.path, resolve); });
    chmodSync(endpoint.path, 0o600);
    binding.endpoint = endpoint; store.put('rpc-binding', `${project_id}:${address}`, binding);
  } catch (error) { server.close(); rmSync(directory, { recursive: true, force: true }); throw error; }
  return {
    endpoint,
    async close() {
      closing = true; rpc.close(); await Promise.allSettled([...jobs]);
      await new Promise(resolve => { server.close(resolve); for (const socket of sockets) socket.destroy(); });
      const current = store.get('rpc-binding', `${project_id}:${address}`);
      if (current?.endpoint?.token === endpoint.token) { delete current.endpoint; store.put('rpc-binding', `${project_id}:${address}`, current); }
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

if (import.meta.main) {
  const [database, project_id, address, sessionFile, option, value, file, ...extra] = process.argv.slice(2);
  const task_id = option === '--task' && value;
  let store, host, relay;
  try {
    requireThat(database && project_id && address && sessionFile && !extra.length && (!option || task_id && !file
      || option === '--tool' && ['read', 'write'].includes(value) && file), 'invalid',
      'Usage: rpc-relay.mjs DATABASE PROJECT MEMBER SESSION_FILE [--task TASK_ID | --tool read|write ABSOLUTE_FILE]');
    store = new TaskStore(database);
    host = await startManagedRpc(store, project_id, address, sessionFile, option === '--tool' ? { tool: value, file } : undefined);
    relay = await serveManagedRpc(store, host, project_id, address);
    let stop;
    const stopped = new Promise(resolve => { stop = resolve; });
    process.once('SIGTERM', stop); process.once('SIGINT', stop);
    console.log('task-runtime RPC relay ready');
    if (task_id) await host.runTask(project_id, address, task_id);
    await stopped;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
  finally { await relay?.close(); await host?.close(); store?.close(); }
}
