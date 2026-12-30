import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { normalizeEvent, parseArgs } from '../scripts/relay_watch.mjs';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/relay_watch.mjs', import.meta.url));
const child = (status = 'working', turn = 1, status_ms = 10, extra = {}) => ({
  address: 't2', parent: 't1', state: 'live', status: { state: status }, turn, status_ms, labels: {}, ...extra,
});
const event = (status, turn = 2, status_ms = 20, extra = {}) => ({ terminal: child(status, turn, status_ms, extra) });

async function fixture(t, changes = {}) {
  const root = await mkdtemp(join(tmpdir(), 'relay-watch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hc = join(root, 'hc');
  const log = join(root, 'calls.jsonl');
  const data = { parent: { address: 't1', state: 'live' }, children: [child()], events: [], ...changes };
  const source = `#!${process.execPath}
import { readFileSync, appendFileSync } from 'node:fs';
const fixture = JSON.parse(process.env.RELAY_FIXTURE);
const args = process.argv.slice(2);
let calls = [];
try { calls = readFileSync(process.env.RELAY_LOG, 'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse); } catch {}
appendFileSync(process.env.RELAY_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'ls') {
  console.log(JSON.stringify({ terminals: [fixture.parent, ...fixture.children].filter(Boolean) }));
} else if (args[0] === 'get') {
  let info = args[1] === 't1' ? fixture.parent : fixture.children.find(child => child.address === args[1]);
  const versions = fixture.gets?.[args[1]];
  if (versions) info = versions[Math.min(calls.filter(call => call[0] === 'get' && call[1] === args[1]).length, versions.length - 1)];
  if (!info) { console.error(JSON.stringify({ error: { kind: 'not_found' } })); process.exit(3); }
  console.log(JSON.stringify(info));
} else if (args[0] === 'events') {
  for (const entry of fixture.events) {
    if (entry.delay) await new Promise(resolve => setTimeout(resolve, entry.delay));
    const line = entry.line ?? entry;
    console.log(typeof line === 'string' ? line : JSON.stringify(line));
  }
  if (fixture.hold) setInterval(() => {}, 10000);
  else process.exitCode = fixture.eventCode ?? 0;
} else {
  console.error('Unexpected command: ' + args.join(' ')); process.exit(99);
}
`;
  await writeFile(hc, source, { mode: 0o700 });
  const env = { ...process.env, HC_TERMINAL_ID: 't1', RELAY_FIXTURE: JSON.stringify(data), RELAY_LOG: log };
  async function calls() {
    return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
  }
  async function run(...args) {
    const result = await exec(process.execPath, [script, '--hc', hc, '--for', '10', ...args], { env, timeout: 5000 });
    const commands = await calls();
    assert.ok(commands.every(call => ['get', 'ls', 'events'].includes(call[0])));
    assert.ok(commands.filter(call => call[0] === 'events').length <= 1);
    return { ...result, calls: commands };
  }
  return { hc, env, calls, run };
}

function reminders(stdout) {
  return stdout.split('\n').filter(line => line.startsWith('[relay] ') && !/^\[relay\] (summary|ready)/u.test(line));
}

function summary(stdout) {
  const lines = stdout.trim().split('\n').filter(line => line.startsWith('[relay] summary '));
  assert.equal(lines.length, 1);
  return Object.fromEntries(lines[0].slice('[relay] summary '.length).split(' ').map(field => field.split('=')));
}

test('normalizeEvent tolerates wrappers, missing fields and string/object statuses', () => {
  assert.deepEqual(normalizeEvent(JSON.stringify({ data: { result: event('done') } })), {
    address: 't2', state: 'live', status: 'done', turn: 2, status_ms: 20,
  });
  assert.deepEqual(normalizeEvent('{"result":{"terminal":"t2","status":"error"}}'), {
    address: 't2', state: null, status: 'error', turn: null, status_ms: null,
  });
  assert.equal(normalizeEvent('{"data":{"terminal":{"address":"t2","state":"finished"}}}').state, 'finished');
  for (const line of ['invalid', '{}', 'null', '[]', '{"terminal":"t2"}', '{"status":"done"}', '{"terminal":"t2\\nspoof","status":"done"}']) {
    assert.equal(normalizeEvent(line), null, line);
  }
});

test('arguments use environment/defaults and validate inputs', () => {
  assert.deepEqual(parseArgs([], { HC_TERMINAL_ID: 't1' }), { parent: 't1', seconds: 900, stall: 0, hc: 'hc', expectLabel: null });
  assert.deepEqual(parseArgs(['--parent', 't9', '--for', '0.5', '--expect-label', 'key=a=b', '--hc', '/tmp/hc'], {}), {
    parent: 't9', seconds: 0.5, stall: 0, expectLabel: ['key', 'a=b'], hc: '/tmp/hc',
  });
  for (const args of [[], ['--parent'], ['--parent', 't1', '--for', '-1'], ['--parent', 't1', '--for', 'NaN'],
    ['--parent', 't1', '--for', 'Infinity'], ['--parent', 't1', '--for', '9999999999'],
    ['--parent', 't1', '--expect-label', 'missing'], ['--parent', 't1', '--unknown', 'x']]) {
    assert.throws(() => parseArgs(args, {}));
  }
  assert.equal(parseArgs(['--stall', '0.2'], { HC_TERMINAL_ID: 't1' }).stall, 0.2);
  for (const value of ['-1', 'NaN', 'Infinity', '9999999999', ' ']) {
    assert.throws(() => parseArgs(['--parent', 't1', '--stall', value], {}));
  }
});

test('done reminds once per address/turn/status_ms; baseline does not replay', async t => {
  const initial = child('done');
  const mock = await fixture(t, { children: [initial], events: [
    { result: { terminals: [{ address: 't1', state: 'live' }, initial] } },
    event('working'), event('done', 3, 30), event('done', 3, 30),
    event('done', 4, 40), event('done', 4, 40),
  ] });
  const { stdout, stderr, calls } = await mock.run();
  assert.equal(stderr, '');
  assert.deepEqual(reminders(stdout), [3, 4].map(turn => `[relay] t2 done（turn ${turn}）若本轮未收到它的汇报，请核对 hc get/read；提醒不代表任务完成或验收通过。`));
  assert.deepEqual(summary(stdout), { reason: 'stream_end', events: '6', reminded: '2', skipped: '0', duplicates: '3', filtered: '0', ignored: '1', baseline: '1' });
  assert.deepEqual(calls, [['ls', '--all', '--json'], ['get', 't1', '--json'], ['get', 't2', '--json'], ['events', '--json']]);
});

test('error and finished remind, including nested and partial events', async t => {
  const mock = await fixture(t, { events: [
    { data: { result: { terminal: 't2', status: 'error', turn: 2, status_ms: 20 } } },
    event(null, 3, 30, { state: 'finished', status: null }),
    { terminal: 't2', state: 'finished' },
  ] });
  const { stdout } = await mock.run();
  assert.match(reminders(stdout)[0], /t2 error（turn 2）/u);
  assert.match(reminders(stdout)[1], /t2 finished（turn 3）/u);
  assert.equal(summary(stdout).reminded, '2');
  assert.equal(summary(stdout).duplicates, '1');
});

test('working/idle and unrelated terminals never remind; malformed lines are skipped', async t => {
  const mock = await fixture(t, { events: [event('working'), event('idle'),
    event('done', 2, 20, { address: 'foreign', parent: 'someone-else' }),
    'not JSON', {}, { terminal: 't2' }, { status: 'done' },
  ] });
  const { stdout } = await mock.run();
  assert.deepEqual(reminders(stdout), []);
  assert.equal(summary(stdout).skipped, '4');
  assert.equal(summary(stdout).ignored, '3');
});

test('expect-label is fetched initially and on changes, suppressing mismatches', async t => {
  const yes = child('working', 1, 10, { labels: { expect_report: 'yes' } });
  const no = child('done', 2, 20, { labels: { expect_report: 'no' } });
  const mock = await fixture(t, { children: [yes], gets: { t2: [yes, no] }, events: [event('done'), event('done')] });
  const { stdout, calls } = await mock.run('--expect-label', 'expect_report=yes');
  assert.deepEqual(reminders(stdout), []);
  assert.equal(summary(stdout).filtered, '2');
  assert.equal(calls.filter(call => call[0] === 'get' && call[1] === 't2').length, 2);
});

test('matching labels permit reminders after a prior mismatch', async t => {
  const no = child('working', 1, 10, { labels: { expect_report: 'no' } });
  const yes = child('done', 2, 20, { labels: { expect_report: 'yes' } });
  const mock = await fixture(t, { children: [no], gets: { t2: [no, yes] }, events: [event('done'), event('done')] });
  const { stdout } = await mock.run('--expect-label', 'expect_report=yes');
  assert.equal(summary(stdout).reminded, '1');
  assert.equal(summary(stdout).duplicates, '1');
});

test('missing parent exits before subscribing and prints summary', async t => {
  const mock = await fixture(t, { parent: null });
  const { stdout, calls } = await mock.run();
  assert.equal(summary(stdout).reason, 'parent_missing');
  assert.ok(!calls.some(call => call[0] === 'events'));
});

for (const parentEvent of [{ type: 'removed', terminal: 't1' }, { result: { terminal: { address: 't1', state: 'finished' } } }]) {
  test(`parent ${JSON.stringify(parentEvent)} ends the single stream`, async t => {
    const mock = await fixture(t, { events: [parentEvent, event('done')], hold: true });
    const { stdout } = await mock.run();
    assert.equal(summary(stdout).reason, 'parent_missing');
    assert.equal(summary(stdout).reminded, '0');
  });
}

test('deadline ends a held event stream without polling', async t => {
  const mock = await fixture(t, { hold: true });
  const { stdout, calls } = await mock.run('--for', '0.8');
  assert.equal(summary(stdout).reason, 'timeout');
  assert.equal(calls.filter(call => call[0] === 'get').length, 2);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`${signal} prints exactly one summary and stops`, async t => {
    const mock = await fixture(t, { events: [event('done')], hold: true });
    const proc = spawn(process.execPath, [script, '--hc', mock.hc, '--for', '10', '--stall', '3'], { env: mock.env });
    t.after(() => proc.kill('SIGKILL'));
    let stdout = '';
    let stderr = '';
    let signaled = false;
    proc.stdout.on('data', chunk => {
      stdout += chunk;
      if (!signaled && stdout.includes('若本轮')) {
        signaled = true;
        proc.kill(signal);
      }
    });
    proc.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise((resolve, reject) => {
      proc.once('error', reject);
      proc.once('close', resolve);
    });
    assert.equal(code, 0, stderr);
    assert.equal(summary(stdout).reason, signal);
  });
}

test('hc stream failures report an error and still summarize', async t => {
  const mock = await fixture(t, { eventCode: 9 });
  await assert.rejects(mock.run(), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /hc events failed/u);
    assert.equal(summary(error.stdout).reason, 'error');
    return true;
  });
});

test('stall fires once per unchanged stopped period without polling', async t => {
  const mock = await fixture(t, { children: [child('idle')], hold: true,
    events: [{ delay: 180, line: event('idle', 1, 10) }] });
  const { stdout, calls } = await mock.run('--stall', '0.1', '--for', '0.7');
  assert.equal(reminders(stdout).filter(line => line.startsWith('[relay] stall')).length, 1);
  assert.equal(calls.filter(call => call[0] === 'get').length, 2);
});

test('working and status chatter do not suppress or renew the delivery check', async t => {
  const mock = await fixture(t, { parent: { address: 't1', state: 'live', status: 'working' }, hold: true,
    events: [
      { delay: 80, line: event('blocked', 1, 11) },
      { delay: 80, line: event('working', 1, 12) },
      { delay: 80, line: { terminal: { address: 't1', status: 'idle', turn: 2 } } },
      { delay: 80, line: event('working', 2, 20) },
    ] });
  const { stdout } = await mock.run('--stall', '0.15', '--for', '0.9');
  assert.equal(reminders(stdout).filter(line => line.startsWith('[relay] stall')).length, 1);
});

test('blocked groups remind once per turn even while parent is working', async t => {
  const mock = await fixture(t, { parent: { address: 't1', state: 'live', status: 'working' },
    children: [child('blocked')], events: [
      event('blocked', 1, 10),
      { terminal: { address: 't1', status: 'idle' } },
      event('blocked', 1, 11), event('blocked', 1, 11),
      event('blocked', 2, 20), event('blocked', 2, 20),
    ] });
  const { stdout } = await mock.run();
  assert.deepEqual(reminders(stdout), Array(2).fill('[relay] blocked：t2 正在等待 — 需要你或用户处理'));
});

for (const args of [[], ['--stall', '0']]) {
  test(`stall is disabled with ${JSON.stringify(args)}`, async t => {
    const mock = await fixture(t, { children: [child('idle')], hold: true });
    const { stdout } = await mock.run(...args, '--for', '0.5');
    assert.deepEqual(reminders(stdout), []);
  });
}

test('deadline clears a pending stall timer', async t => {
  const mock = await fixture(t, { children: [child('idle')], hold: true });
  const { stdout } = await mock.run('--stall', '3', '--for', '0.5');
  assert.deepEqual(reminders(stdout), []);
  assert.equal(summary(stdout).reason, 'timeout');
});

test('all finished members cancel the delivery check', async t => {
  const mock = await fixture(t, { hold: true, events: [{ terminal: 't2', state: 'finished' }] });
  const { stdout } = await mock.run('--stall', '0.1', '--for', '0.6');
  assert.equal(reminders(stdout).filter(line => line.startsWith('[relay] stall')).length, 0);
});

test('status counter changes do not restart the delivery interval', async t => {
  const mock = await fixture(t, { children: [child('idle')], hold: true,
    events: [{ delay: 250, line: event('idle', 2, 20) }] });
  const { stdout } = await mock.run('--stall', '0.4', '--for', '0.65');
  assert.equal(reminders(stdout).filter(line => line.startsWith('[relay] stall')).length, 1);
});

test('symlinked entry reports ready once after stream snapshot and then stops', async t => {
  const snapshot = { terminals: [{ address: 't1', state: 'live' }, child()] };
  const mock = await fixture(t, { events: [{ delay: 80, line: snapshot }, snapshot], hold: true });
  const dir = await mkdtemp(join(tmpdir(), 'relay-link-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const link = join(dir, 'relay_watch.mjs');
  await symlink(script, link);
  const { stdout } = await exec(process.execPath, [link, '--hc', mock.hc, '--for', '0.6'], {
    env: mock.env, timeout: 5000,
  });
  assert.equal(stdout.split('\n').filter(line => line.startsWith('[relay] ready ')).length, 1);
  assert.equal(summary(stdout).reason, 'timeout');
  assert.deepEqual(reminders(stdout), []);
});

test('a stream exiting before snapshot never claims readiness', async t => {
  const mock = await fixture(t);
  const { stdout } = await mock.run();
  assert.ok(!stdout.includes('[relay] ready '));
  assert.equal(summary(stdout).reason, 'stream_end');
});

test('no active members produce no delivery check', async t => {
  const mock = await fixture(t, { children: [], hold: true });
  const { stdout } = await mock.run('--stall', '0.1', '--for', '0.5');
  assert.deepEqual(reminders(stdout), []);
});

test('excluded members cannot trigger blocked or delivery reminders', async t => {
  const mock = await fixture(t, { children: [child('blocked')], hold: true, events: [event('blocked')] });
  const { stdout } = await mock.run('--expect-label', 'expect_report=yes', '--stall', '0.1', '--for', '0.5');
  assert.deepEqual(reminders(stdout), []);
});
