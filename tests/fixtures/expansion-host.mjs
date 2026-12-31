// Only hc and the OMP session host are synthetic. Each seat loads the actual native extension.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, openSync, readFileSync, writeFileSync, renameSync, unlinkSync, watch } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [command, ...args] = process.argv.slice(2);
const base = process.env.HOME, repo = process.cwd(), state = process.env.TEST_STATE;
const path = name => join(base, name);
const read = name => JSON.parse(readFileSync(path(name)));
const print = value => console.log(JSON.stringify(value));
function save(name, value) {
  writeFileSync(path(name + '.tmp'), JSON.stringify(value));
  renameSync(path(name + '.tmp'), path(name));
}
function terminal(address, pid, argv, labels, parent) {
  const item = { address, created_ms: Date.now() + 100, labels, parent, state: 'live',
    foreground: { pid, cwd: repo, argv }, status: { app: 'omp', state: 'done' } };
  save(address, item);
  return item;
}

if (command === 'server') print({ core: { id: 'fixture' } });
else if (command === 'get') {
  const item = read(args[0]);
  const session = item.foreground.argv.at(-1);
  if (args[0] === 'tester-2' && existsSync(path('interrupt-bind')) && existsSync(join(state, `${session}.bound`))) {
    unlinkSync(path('interrupt-bind'));
    process.exit(1);
  }
  if (args[0] === 'tester-2' && existsSync(path('interrupt-launch')) && process.env.AGENTTEAM_SEAT === 'pm') {
    unlinkSync(path('interrupt-launch'));
    process.exit(1);
  }
  print(item);
} else if (command === 'send') {
  const [address, message] = args.filter(a => a !== '--json');
  if (address !== 'pm') process.exit(2);
  if (/^\/agentteam-(admin|recover) [a-f0-9-]{36}$/.test(message)) save('admin', message.slice(1).split(' '));
  else appendFileSync(path('goals'), message + '\n');
  print({ address, started: true });
} else if (command === 'run') {
  const labels = {}, env = { ...process.env };
  for (let i = 0; i < args.length; i++) if (args[i] === '--label') {
    const [key, value] = args[i + 1].split('='); labels[key] = value;
  }
  for (const arg of args.slice(args.indexOf('--') + 2, args.indexOf('omp'))) {
    const eq = arg.indexOf('='); env[arg.slice(0, eq)] = arg.slice(eq + 1);
  }
  const option = args.includes('--resume') ? '--resume' : '--session-id';
  const session = args[args.indexOf(option) + 1];
  const address = env.HC_TERMINAL_ID = `${env.AGENTTEAM_SEAT}-${env.AGENTTEAM_LINE || 1}${option === '--resume' ? '-resumed' : ''}`;
  const pm = args.includes('--no-parent');
  if (pm) env.TEST_EXTENSION = args[args.indexOf('--extension') + 1];
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'seat', session], { env, stdio: 'ignore' });
  child.unref();
  const info = terminal(address, child.pid, ['omp', option, session], labels, pm ? null : args[args.indexOf('--parent') + 1]);
  save(address, { ...info, die_with_parent: !pm && !args.includes('--outlive-parent') });
  appendFileSync(path('runs'), address + '\n');
  print({ address, created_ms: info.created_ms, parent: info.parent });
} else if (command === 'seat') {
  const [session] = args, file = join(state, session), pm = process.env.AGENTTEAM_SEAT === 'pm';
  const watchdog = setTimeout(() => process.exit(2), 30000);
  try {
    const { default: nativeTeam } = await import(process.env.TEST_EXTENSION || '../../agentteam/lead/native-team.mjs');
    if (pm && !process.env.TEST_EXTENSION) {
      const request = JSON.parse(readFileSync(join(state, 'launch.json')));
      terminal('pm', process.pid, ['omp', '--session-id', session], { 'herdr.space': 'isolated', 'agentteam.controller': request.operation_id,
        'agentteam.runtime': 'lead', 'agentteam.lines': '1', 'agentteam.designer': '0', 'agentteam.recover': '1', 'agentteam.expand': '1' }, null);
    }
    const hooks = [], commands = {};
    if (existsSync(file)) openSync(file, 'r');
    const host = { isIdle: () => true, ui: { notify: message => { throw new Error(message); } },
      sessionManager: { getSessionId: () => session, getSessionFile: () => file, isSessionConfirmedOnDisk: () => existsSync(file),
        ensureOnDisk: () => writeFileSync(file, JSON.stringify({ type: 'session', id: session }), { flag: 'wx', mode: 0o600 }) } };
    nativeTeam({ on: (name, fn) => { if (name === 'session_start') hooks.push(fn); }, registerCommand: (name, def) => { commands[name] = def; },
      setActiveTools() {}, registerTool() {}, zod: { object: () => ({ strict() {} }), enum: x => x, string: () => ({ describe: x => x }) } });
    for (const hook of hooks) await hook({}, host);
    if (pm && process.send) {
      watch(base, async (_, name) => {
        if (name !== 'admin' || !existsSync(path(name))) return;
        const [action, id] = read(name); unlinkSync(path(name));
        try { await commands[action].handler(id, host); }
        catch (error) { appendFileSync(path('errors'), error.stack + '\n'); }
      });
      process.send('ready');
    }
    clearTimeout(watchdog);
  } catch (error) { appendFileSync(path('errors'), error.stack + '\n'); process.exit(1); }
} else process.exit(2);
