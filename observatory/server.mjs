#!/usr/bin/env node
import { createServer } from 'node:http';
import { readFileSync, mkdirSync, chmodSync, realpathSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.mjs';
import { Collector, validateConfig } from './collector.mjs';

const web = new URL('./web/', import.meta.url);
const assets = new Map(['index.html', 'shell.mjs', 'shell.css', 'client.mjs', 'team-view.mjs', 'team-view.css'].map(name => [`/${name}`, name]));
export function selectionFrom(params) {
  const selection = {};
  for (const key of params.keys()) if (!['team', 'session', 'role', 'from', 'to'].includes(key)) throw new Error('invalid filter');
  for (const key of ['team', 'session', 'role']) {
    const value = params.get(key);
    if (value) { if (!/^[\w.:-]{1,100}$/u.test(value)) throw new Error('invalid filter'); selection[key] = value; }
  }
  for (const key of ['from', 'to']) {
    const value = params.get(key);
    if (value) { if (!/^\d{1,15}$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('invalid time'); selection[key] = Number(value); }
  }
  if (selection.from && selection.to && selection.from > selection.to) throw new Error('invalid time range');
  return selection;
}
export function createObservatory({ store, config = { sources: [] }, port = 0 }) {
  const peers = new Set();
  const publish = () => { for (const flush of peers) flush(); };
  const collector = new Collector(store, config, publish);
  collector.onError = () => { console.error('Observatory collector transaction failed; file cursor retained'); };
  const server = createServer((req, res) => {
    const address = server.address();
    const allowedHosts = new Set([`127.0.0.1:${address.port}`, `localhost:${address.port}`]);
    const host = req.headers.host;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if (!allowedHosts.has(host) || req.headers.origin && ![...allowedHosts].some(h => req.headers.origin === `http://${h}`) || req.headers['sec-fetch-site'] === 'cross-site') { res.writeHead(403); res.end('Forbidden origin or host'); return; }
    if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }); res.end('Read only'); return; }
    let url; try { url = new URL(req.url, `http://${host}`); } catch { res.writeHead(400); res.end('Invalid URL'); return; }
    const json = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
    try {
      if (url.pathname === '/api/snapshot') { json(200, store.snapshot(selectionFrom(url.searchParams))); return; }
      if (url.pathname === '/api/evidence') {
        const id = url.searchParams.get('id');
        if (!id || !/^[a-f0-9]{64}$/u.test(id)) { json(400, { error: 'invalid evidence id' }); return; }
        const rows = store.evidence(id); json(rows ? 200 : 404, rows ? { events: rows, redacted: true } : { error: 'not found' }); return;
      }
      if (url.pathname === '/api/events') {
        const after = req.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0';
        if (!/^\d{1,16}$/u.test(after) || !Number.isSafeInteger(Number(after))) { json(400, { error: 'invalid cursor' }); return; }
        let cursor = Number(after);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write('retry: 1500\n\n');
        const flush = () => {
          if (res.destroyed) return;
          if (cursor > store.sequence()) { cursor = store.sequence(); res.write(`id: ${cursor}\nevent: reset\ndata: {"reason":"ledger-cursor-reset"}\n\n`); }
          const changes = store.changes(cursor);
          for (const seq of changes) {
            cursor = seq;
            if (!res.write(`id: ${seq}\nevent: change\ndata: {"sequence":${seq}}\n\n`)) { res.end(); return; }
          }
          if (changes.length === 256) setImmediate(flush);
        };
        peers.add(flush); flush();
        const heartbeat = setInterval(() => { if (!res.write(': heartbeat\n\n')) res.end(); }, 15000);
        req.on('close', () => { clearInterval(heartbeat); peers.delete(flush); }); return;
      }
      if (url.pathname === '/api/health') { json(200, { service: 'herdr-observatory', readOnly: true, sequence: store.sequence() }); return; }
      if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      const asset = url.pathname === '/' ? 'index.html' : assets.get(url.pathname);
      if (!asset) { json(404, { error: 'not found' }); return; }
      res.writeHead(200, { 'Content-Type': asset.endsWith('.mjs') ? 'text/javascript; charset=utf-8' : asset.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8' });
      res.end(readFileSync(new URL(asset, web)));
    } catch { json(400, { error: 'Invalid request or unavailable query' }); }
  });
  return {
    server, collector,
    async start() { await new Promise((ok, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', ok); }); await collector.start(); return `http://127.0.0.1:${server.address().port}`; },
    async close() { collector.close(); server.closeAllConnections(); await new Promise(ok => server.close(ok)); },
  };
}
async function main() {
  const args = process.argv.slice(2), options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--config', '--data', '--port'].includes(args[i]) || !args[i + 1]) throw new Error('Usage: node observatory/server.mjs --config <allowlist.json> [--data <directory>] [--port <1024-65535>]');
    options[args[i].slice(2)] = args[i + 1];
  }
  if (!options.config) throw new Error('--config is required; no automatic log discovery');
  const config = validateConfig(JSON.parse(readFileSync(realpathSync(options.config), 'utf8')));
  const data = resolve(options.data ?? '.context/observatory-data');
  const port = options.port ? Number(options.port) : 4318;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('invalid port');
  process.umask(0o077);
  mkdirSync(data, { recursive: true, mode: 0o700 }); chmodSync(data, 0o700);
  const store = new Store(resolve(data, 'observatory.sqlite'));
  const app = createObservatory({ store, config, port });
  const stop = async () => { await app.close(); store.close(); process.exitCode = 0; };
  process.once('SIGINT', stop); process.once('SIGTERM', stop); process.once('SIGHUP', stop);
  try { const url = await app.start(); console.log(`Herdr Observatory ready ${url} (read-only, ${config.sources.length} registered files)`); }
  catch (error) { await app.close(); store.close(); throw error; }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => { console.error('Observatory failed to start; check config, port and local permissions'); process.exitCode = 1; });
