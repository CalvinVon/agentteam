#!/usr/bin/env node
// Node 20+. Read-only hc observations; stdout reminders never acknowledge reports.
import { execFile, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const address = value => typeof value === 'string' && value.length > 0 && !/[\s\x00-\x1f\x7f]/u.test(value);
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

function layers(value) {
  const result = [];
  while (object(value)) {
    result.unshift(value);
    value = [value.data, value.result, value.params, value.event].find(object);
  }
  return result;
}

function decode(line) {
  try { return layers(JSON.parse(line)); } catch { return []; }
}

function facts(parts) {
  const terminal = parts.map(part => part.terminal).find(object);
  return terminal ? [terminal, ...parts] : parts;
}

/** Unknown or incomplete lines return null; no screen-text inference. */
export function normalizeEvent(line) {
  const parts = decode(line);
  const sources = facts(parts);
  const pick = key => sources.find(source => source[key] !== undefined)?.[key];
  const addr = pick('address') ?? sources.map(source => source.terminal).find(address);
  const rawState = pick('state');
  const kind = parts.map(part => typeof part.type === 'string' ? part.type : null).find(Boolean);
  const state = typeof rawState === 'string' ? rawState
    : kind === 'finished' || kind === 'removed' ? 'finished' : null;
  const rawStatus = pick('status');
  const status = object(rawStatus) ? rawStatus.state : rawStatus;
  if (!address(addr) || (typeof state !== 'string' && typeof status !== 'string')) return null;
  return {
    address: addr,
    state,
    status: typeof status === 'string' ? status : null,
    turn: number(pick('turn') ?? (object(rawStatus) ? rawStatus.turn : null)),
    status_ms: number(pick('status_ms') ?? (object(rawStatus) ? rawStatus.status_ms : null)),
  };
}

function unwrap(value) {
  return layers(value)[0] ?? {};
}

function kind(parts) {
  return parts.flatMap(part => [part.type, part.kind, part.event, part.method])
    .find(value => typeof value === 'string' && /(?:^|[._])(?:removed|finished)$/u.test(value));
}

export function parseArgs(args, env = process.env) {
  const options = { parent: env.HC_TERMINAL_ID, seconds: 900, stall: 600, hc: 'hc', expectLabel: null };
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!['--parent', '--for', '--stall', '--expect-label', '--hc'].includes(flag) || value === undefined || value.startsWith('--')) {
      throw new Error(usage);
    }
    if (flag === '--parent') options.parent = value;
    if (flag === '--hc') options.hc = value;
    if (flag === '--for') options.seconds = value.trim() ? Number(value) : NaN;
    if (flag === '--stall') options.stall = value.trim() ? Number(value) : NaN;
    if (flag === '--expect-label') {
      const equals = value.indexOf('=');
      if (equals < 1) throw new Error('--expect-label requires key=value');
      options.expectLabel = [value.slice(0, equals), value.slice(equals + 1)];
    }
  }
  if (!address(options.parent)) throw new Error('--parent or HC_TERMINAL_ID is required');
  if (!options.hc || options.hc.includes('\0')) throw new Error('--hc requires an executable path');
  if (!Number.isFinite(options.seconds) || options.seconds < 0 || options.seconds * 1000 > 2_147_483_647) {
    throw new Error('--for must be a nonnegative duration within the Node timer range');
  }
  if (!Number.isFinite(options.stall) || options.stall < 0 || options.stall * 1000 > 2_147_483_647) {
    throw new Error('--stall must be a nonnegative duration within the Node timer range');
  }
  return options;
}

export async function watch(options, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const counts = { events: 0, reminded: 0, skipped: 0, duplicates: 0, filtered: 0, ignored: 0, baseline: 0 };
  const controller = new AbortController();
  const streams = new Set();
  const previous = new Map();
  const reminded = new Set();
  const unknown = new Set();
  const labels = new Map();
  let reason;
  let exitCode = 0;
  let parentStatus;
  let stallTimer;
  let stallReminded = false;
  const blockedReminded = new Set();
  const stop = why => {
    if (reason) return;
    reason = why;
    controller.abort();
    clearTimeout(stallTimer);
    for (const child of streams) {
      child.kill();
      child.reader?.close();
    }
  };
  const onInt = () => stop('SIGINT');
  const onTerm = () => stop('SIGTERM');
  process.once('SIGINT', onInt);
  process.once('SIGTERM', onTerm);
  const timer = setTimeout(() => stop('timeout'), options.seconds * 1000);
  const key = event => event.state === 'finished'
    ? JSON.stringify([event.address, 'finished'])
    : JSON.stringify([event.address, event.turn, event.status_ms]);
  const fingerprint = event => JSON.stringify([event.state, event.status, event.turn, event.status_ms]);

  function checkTeam(changed = false) {
    if (changed) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
      stallReminded = false;
    }
    if (controller.signal.aborted) return;
    const members = [parentStatus, ...previous.values()].filter(Boolean);
    if (members.some(member => member.state !== 'finished' && (member.state === 'working' || member.status === 'working'))) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
      stallReminded = false;
      blockedReminded.clear();
      return;
    }
    const blocked = [...previous.values()].filter(member => member.state !== 'finished' && (member.status === 'blocked' || member.state === 'blocked'))
      .sort((a, b) => a.address.localeCompare(b.address));
    if (blocked.length) {
      const group = JSON.stringify(blocked.map(member => [member.address, member.turn]));
      if (!blockedReminded.has(group)) {
        blockedReminded.add(group);
        stdout.write(`[relay] blocked：${blocked.map(member => member.address).join(', ')} 正在等待 — 需要你或用户处理\n`);
      }
    }
    if (options.stall > 0 && !stallTimer && !stallReminded) {
      stallTimer = setTimeout(() => {
        stallTimer = undefined;
        if (controller.signal.aborted) return;
        stallReminded = true;
        stdout.write(`[relay] stall ${options.stall}s：团队无人在工作（parent 与全部子成员均已停）— 请分派新工作，或用一次真实提问把阻塞变成用户决策。\n`);
      }, options.stall * 1000);
    }
  }
  async function get(target) {
    try {

      const { stdout: text } = await exec(options.hc, ['get', target, '--json'], { signal: controller.signal });
      const info = unwrap(JSON.parse(text));
      if (!address(info.address)) throw new Error(`hc get ${target}: invalid metadata`);
      return info;
    } catch (error) {
      let missing = error.code === 3;
      try { missing ||= JSON.parse(error.stderr).error?.kind === 'not_found'; } catch {}
      if (missing) return null;
      throw error;
    }
  }

  async function matches(addr, info) {
    if (!options.expectLabel) return true;
    info ??= await get(addr);
    const [label, value] = options.expectLabel;
    const match = object(info?.labels) && Object.hasOwn(info.labels, label) && info.labels[label] === value;
    labels.set(addr, match);
    return match;
  }

  async function consume(line) {
    counts.events++;
    if (/"type"\s*:\s*"title"/u.test(line)) { counts.ignored++; return; }
    const event = normalizeEvent(line);
    if (!event) { counts.skipped++; return; }
    if (!previous.has(event.address)) {
      if (event.address === options.parent || unknown.has(event.address)) { counts.ignored++; return; }
      let info;
      try { info = await get(event.address); } catch { info = undefined; }
      const seeded = info ? normalizeEvent(JSON.stringify(info)) : null;
      if (!seeded || info.parent !== options.parent) { unknown.add(event.address); counts.ignored++; return; }
      previous.set(seeded.address, seeded);
      reminded.add(key(seeded));
      counts.baseline++;
      await matches(seeded.address, info);
      checkTeam(true);
      return;
    }
    const old = previous.get(event.address);
    // Partial events retain known counters, never invent a turn or timestamp.
    event.turn ??= old?.turn ?? null;
    event.status_ms ??= old?.status_ms ?? null;
    event.state ??= old.state;
    event.status ??= old.status;
    const changed = !old || fingerprint(event) !== fingerprint(old);
    previous.set(event.address, event);
    checkTeam(changed);
    if (options.expectLabel && (changed || !labels.has(event.address))) await matches(event.address);
    const what = event.state === 'finished' ? 'finished' : event.status === 'error' ? 'error'
      : event.status === 'done' || event.state === 'done' ? 'done' : null;
    if (!what) { counts.ignored++; return; }
    if (reminded.has(key(event))) { counts.duplicates++; return; }
    if (options.expectLabel && !labels.get(event.address)) { counts.filtered++; return; }
    if (controller.signal.aborted) return;
    reminded.add(key(event));
    counts.reminded++;
    stdout.write(`[relay] ${event.address} ${what}（turn ${event.turn ?? '?'}）若本轮未收到它的汇报，请核对 hc get/read；提醒不代表任务完成或验收通过。\n`);
  }

  async function follow(handle) {
    const child = spawn(options.hc, ['events', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
    streams.add(child);
    let errors = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-8192); });
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code));
    });
    // Install the rejection handler before awaiting asynchronous line processing.
    closed.catch(() => {});
    child.reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    try {
      for await (const line of child.reader) {
        if (controller.signal.aborted) break;
        await handle(line);
      }
      const code = await closed;
      if (!controller.signal.aborted) {
        if (code !== 0) throw new Error(`hc events failed (${code}): ${errors.trim()}`);
        stop('stream_end');
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        exitCode = 1;
        stderr.write(`[relay] ${error.message}\n`);
        stop('error');
      }
    } finally {
      child.kill('SIGKILL');
      streams.delete(child);
    }
  }

  try {
    const { stdout: text } = await exec(options.hc, ['ls', '--all', '--json'], { signal: controller.signal });
    const listing = unwrap(JSON.parse(text));
    if (!Array.isArray(listing.terminals)) throw new Error('hc ls: invalid terminal list');
    const parent = await get(options.parent);
    if (!parent || parent.state === 'finished') stop('parent_missing');
    else {
      for (const child of listing.terminals.filter(child => child.parent === parent.address)) {
        const info = await get(child.address);
        if (!info) continue;
        const event = normalizeEvent(JSON.stringify(info));
        if (!event) continue;
        previous.set(event.address, event);
        reminded.add(key(event));
        counts.baseline++;
        await matches(event.address, info);
      }
      if (!controller.signal.aborted) {
        // One global stream also observes parent removal; only baseline children relay.
        parentStatus = normalizeEvent(JSON.stringify(parent));
        checkTeam();
        await follow(async line => {
          const parts = decode(line);
          const info = facts(parts);
          const snapshot = parts.find(part => Array.isArray(part.terminals));
          const addr = info.map(part => part.address ?? (typeof part.terminal === 'string' ? part.terminal : null)).find(address);
          if ((snapshot && !snapshot.terminals.some(terminal => terminal.address === parent.address))
            || (addr === parent.address && (kind(parts) || normalizeEvent(line)?.state === 'finished'))) {
            stop('parent_missing');
            return;
          }
          const updateParent = value => {
            const next = normalizeEvent(value);
            if (!next) return;
            for (const field of ['state', 'status', 'turn', 'status_ms']) next[field] ??= parentStatus?.[field] ?? null;
            const changed = fingerprint(next) !== fingerprint(parentStatus);
            parentStatus = next;
            checkTeam(changed);
          };
          if (snapshot) {
            for (const terminal of snapshot.terminals) {
              if (terminal.address === parent.address) updateParent(JSON.stringify(terminal));
              else if (previous.has(terminal.address)) await consume(JSON.stringify(terminal));
            }
          } else if (addr === parent.address) updateParent(line);
          else await consume(line);
        });
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      exitCode = 1;
      stderr.write(`[relay] ${error.message}\n`);
      stop('error');
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(stallTimer);
    process.removeListener('SIGINT', onInt);
    process.removeListener('SIGTERM', onTerm);
    for (const child of streams) child.kill('SIGKILL');
    stdout.write(`[relay] summary reason=${reason ?? 'stream_end'} ${Object.entries(counts).map(([name, count]) => `${name}=${count}`).join(' ')}\n`);
  }
  return { ...counts, reason: reason ?? 'stream_end', exitCode };
}

const usage = 'Usage: relay_watch.mjs [--parent <address>] [--for <seconds>] [--stall <seconds, default 600, 0 disables>] [--expect-label <key=value>] [--hc <path>]';
const self = realpathSync(fileURLToPath(import.meta.url));
const invoked = process.argv[1] ? realpathSync(process.argv[1]) : null;
if (invoked && self === invoked) {
  if (process.argv.slice(2).some(flag => flag === '--help' || flag === '-h')) {
    process.stdout.write(`${usage}\n`);
  } else {
    try { process.exitCode = (await watch(parseArgs(process.argv.slice(2)))).exitCode; }
    catch (error) { process.stderr.write(`[relay] ${error.message}\n`); process.exitCode = 2; }
  }
}
