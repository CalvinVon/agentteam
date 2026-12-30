import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const packaged = existsSync(join(here, 'manifest.json'));
export const root = packaged ? here : resolve(here, '../..');
const home = join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'herdr-agent-orchestration', 'agentteam-lead');
const current = join(home, 'current');
const digest = data => createHash('sha256').update(data).digest('hex');
const sources = ['SKILL.md', 'agentteam.mjs', 'install.mjs', 'project.mjs', 'native-team.mjs', 'manual.mjs',
  'references/setup.md', 'references/local.md', 'references/team.md', 'references/roles.md',
  'references/handoff.md', 'references/recovery.md', 'references/runtime.md'];
const support = ['LICENSE', 'agentteam/checks/workflow.mjs', 'scripts/team_registry.py', 'scripts/team_obligations.mjs'];

export function check(ok, reason) {
  if (!ok) throw new Error(`AgentTeam · ${reason}`);
}

export function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  check(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077) && realpathSync(path) === path,
    '本机目录不属于当前用户、指向其他位置或权限过宽，请检查 XDG 目录。');
}

// Only the self-contained distribution is installable. npm links its bin to the packaged CLI.
const packageJson = version => JSON.stringify({
  name: 'agentteam-lead', version: `0.0.0-local-${version.slice(0, 12)}`, private: true, license: 'MIT',
  engines: { node: '>=24.19.0' }, bin: { agentteam: 'agentteam.mjs' },
}, null, 2) + '\n';

// A distribution contains its own dependency tree. Only the source checkout needs the build layout.
function inventory(dir, { source = false, retiring = false } = {}) {
  // Only uninstall may encounter pre-reference releases. The original manifest and directory digest must still match.
  const leadFiles = retiring && !existsSync(join(dir, 'references'))
    ? sources.filter(name => !name.includes('/') && (name !== 'manual.mjs' || existsSync(join(dir, name)))) : sources;
  const names = [...leadFiles, ...support, ...readdirSync(join(dir, 'task-runtime')).filter(name => /\.(?:mjs|json|yml)$/.test(name)).map(name => `task-runtime/${name}`)].sort();
  const files = {};
  for (const name of names) {
    const file = join(source && sources.includes(name) ? here : dir, name);
    check(realpathSync(file) === file && lstatSync(file).isFile(), '发布文件路径异常。');
    files[name] = digest(readFileSync(file));
  }
  const version = digest(JSON.stringify(files));
  if (!source) {
    const manifest = join(dir, 'manifest.json');
    check(lstatSync(manifest).isFile() && readFileSync(manifest, 'utf8') === JSON.stringify({ version, files }), '版本文件校验失败，请用完整的 Skill 包恢复。');
    const metadata = join(dir, 'package.json');
    const stat = lstatSync(metadata, { throwIfNoEntry: false });
    if (!retiring || stat) check(stat?.isFile() && readFileSync(metadata, 'utf8') === packageJson(version), '全局包信息校验失败。');
    const allowed = new Set(['manifest.json', 'package.json', ...names, 'references', 'agentteam', 'agentteam/checks', 'scripts', 'task-runtime']);
    check(readdirSync(dir, { recursive: true }).every(name => allowed.has(name)), '版本目录有额外文件，已保留原目录。');
  }
  return { version, files };
}

export function verify() {
  return inventory(root, { source: !packaged });
}

function stage(parent, release) {
  const tmp = mkdtempSync(join(parent, '.install-'));
  try {
    for (const name of Object.keys(release.files)) {
      const file = join(tmp, name);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      copyFileSync(join(sources.includes(name) ? here : root, name), file);
    }
    writeFileSync(join(tmp, 'manifest.json'), JSON.stringify(release), { mode: 0o600 });
    writeFileSync(join(tmp, 'package.json'), packageJson(release.version), { mode: 0o600 });
    check(inventory(tmp).version === release.version, '复制期间内容变化，请重试安装。');
    return tmp;
  } catch (error) { rmSync(tmp, { recursive: true }); throw error; }
}

function activeVersion() {
  const stat = lstatSync(current, { throwIfNoEntry: false });
  if (!stat) return null;
  check(stat.isSymbolicLink() && /^[a-f0-9]{64}$/.test(readlinkSync(current)), '当前版本入口不属于本安装器，已保留。');
  return readlinkSync(current);
}

export function install(destination) {
  const release = verify(), { version } = release;
  if (destination) {
    const target = resolve(destination);
    check(!lstatSync(target, { throwIfNoEntry: false }), '发布目标已存在，不覆盖其他安装。');
    const tmp = stage(dirname(target), release);
    try { renameSync(tmp, target); } catch (error) { rmSync(tmp, { recursive: true }); throw error; }
    return { state: 'packed', version };
  }
  privateDirectory(home);
  const previous = activeVersion(), dir = join(home, version);
  if (!existsSync(dir)) {
    const tmp = stage(home, release);
    try { renameSync(tmp, dir); }
    catch (error) {
      rmSync(tmp, { recursive: true });
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
  }
  check(inventory(dir).version === version, '已有同名版本内容不匹配，已停止切换。');
  if (previous !== version) {
    const link = join(home, `.current-${process.pid}`);
    symlinkSync(version, link);
    try { renameSync(link, current); } finally { rmSync(link, { force: true }); }
  }
  return { state: previous === version ? 'installed' : previous ? 'upgraded' : 'installed', version, dir };
}

export function uninstall() {
  if (!existsSync(home)) return { state: 'uninstalled', removed: 0 };
  privateDirectory(home);
  const active = activeVersion();
  const versions = readdirSync(home).filter(name => /^[a-f0-9]{64}$/.test(name));
  for (const version of versions) {
    const dir = join(home, version);
    check(lstatSync(dir).isDirectory() && inventory(dir, { retiring: true }).version === version, '版本内容不一致，已保留全部文件。');
    const usage = join(home, `${version}.used`);
    if (existsSync(usage)) {
      const server = JSON.parse(execFileSync('hc', ['server', 'status', '--json'], { encoding: 'utf8', timeout: 5000 }));
      check(lstatSync(usage).isFile() && readFileSync(usage, 'utf8') === server.core.id, '需由原 Herdr Core 核对在用版本，已保留。');
      const result = JSON.parse(execFileSync('hc', ['ls', '--label', `agentteam.runtime=${version}`, '--json'], { encoding: 'utf8', timeout: 5000 }));
      check((result.terminals ?? result).length === 0, '仍有原生项目使用此版本，已保留程序和项目。请先在原宿主结束会话。');
    }
  }
  if (active) unlinkSync(current);
  for (const version of versions) {
    rmSync(join(home, version), { recursive: true });
    rmSync(join(home, `${version}.used`), { force: true });
  }
  return { state: 'uninstalled', removed: versions.length, projects: 'preserved' };
}

export function markInUse(dir, core) {
  check(dirname(dir) === home && basename(dir) === activeVersion(), '版本已切换，重新接入即可。');
  const usage = `${dir}.used`;
  if (!existsSync(usage)) writeFileSync(usage, core, { flag: 'wx', mode: 0o600 });
  check(lstatSync(usage).isFile() && readFileSync(usage, 'utf8') === core, '当前程序由其他 Core 使用，请核对原宿主。');
}
