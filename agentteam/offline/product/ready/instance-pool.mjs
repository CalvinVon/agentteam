import { createHmac } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

// Same Darwin open(2) lock as the controller, on an independent open file description.
const exclusive = 0x20 | constants.O_NONBLOCK | constants.O_NOFOLLOW;
const stat = path => lstatSync(path, { bigint: true });
function identity(s, directory = true) {
  if (!(directory ? s.isDirectory() : s.isFile() && s.nlink === 1n)
    || s.uid !== BigInt(process.getuid()) || (s.mode & 0o077n)) throw Error('unsafe_instance');
  return [s.dev, s.ino, s.birthtimeNs].join('/');
}

// Keep the native launch boundary closed to caller-supplied paths and descriptors.
const reservations = new WeakMap();
export function reserveInstance(pool) {
  const create = reservations.get(pool);
  if (!create) throw Error('invalid_pool');
  return create();
}

// Keep the standalone managed host independent of TaskStore. Only a successful
// persistent takeover can reach the private collector.
export async function takeoverWithInstances(ticket, expectedGeneration) {
  const { takeover } = await import('../project.mjs');
  const lease = takeover(ticket, expectedGeneration);
  try {
    const pool = instancePool(lease, ticket.key);
    return { ...lease, pool, release() {
      try { pool.close(); } finally { lease.release(); }
    } };
  } catch (e) {
    lease.release();
    throw e;
  }
}

// Called only after successful takeover, until lease.release(). No database paths or
// directory names from a caller, seat, or marker. Only this project's pool is listed.
function instancePool({ projectId, generation }, key) {
  const sign = data => createHmac('sha256', key).update(JSON.stringify(['m24b', projectId, data])).digest('hex');
  const pool = join(import.meta.dirname, '.pool-' + sign('pool'));
  if (!lstatSync(pool, { throwIfNoEntry: false })) mkdirSync(pool, { mode: 0o700 });
  const parent = identity(stat(pool));
  let active = true;
  function checkPool() {
    if (!active || identity(stat(pool)) !== parent) throw Error('pool_changed');
  }
  function snapshot(root, fd) {
    checkPool();
    return { parent, name: basename(root), root: identity(stat(root)),
      marker: identity(fstatSync(fd, { bigint: true }), false),
      children: ['home', 'codex', 'tmp', 'work'].map(name => identity(stat(join(root, name)))) };
  }

  // With a direct child close receipt, require our original seal. On takeover,
  // require an earlier generation, witnessed lock handoff AND native disappearance.
  function collect(root, direct) {
    let fd;
    try {
      checkPool();
      identity(stat(root));
      const marker = join(root, '.use');
      const before = identity(stat(marker), false);
      fd = openSync(marker, exclusive);
      const s = fstatSync(fd, { bigint: true });
      if (identity(s, false) !== before || s.size > 512n) return 'unverified';
      const { epoch, pid, mac } = JSON.parse(readFileSync(fd, 'utf8'));
      if (!Number.isSafeInteger(epoch) || epoch < 1 || mac !== sign([epoch, pid, snapshot(root, fd)])) return 'unverified';
      if (direct) {
        if (epoch !== generation || direct !== mac) return 'unverified';
      } else {
        if (epoch >= generation || !Number.isSafeInteger(pid) || pid < 2) return 'unverified';
        try { process.kill(pid, 0); return 'in_use'; }
        catch (e) { if (e.code !== 'ESRCH') return 'unverified'; }
      }
      if (identity(stat(marker), false) !== before || mac !== sign([epoch, pid, snapshot(root, fd)]))
        return 'unverified';
      rmSync(root, { recursive: true });
      return 'removed';
    } catch (e) {
      return e.code === 'EAGAIN' ? 'in_use' : 'unverified';
    } finally { if (fd !== undefined) closeSync(fd); }
  }

  const recovery = Object.freeze(readdirSync(pool).map(name => Object.freeze({
    id: sign(name).slice(0, 16),
    status: /^\.instance-[a-zA-Z0-9]{6}$/.test(name) ? collect(join(pool, name)) : 'unverified',
  })));
  const scope = Object.freeze({
    recovery,
    close() {
      reservations.delete(scope);
      checkPool();
      active = false;
      try { rmdirSync(pool); }
      catch (e) { if (e.code !== 'ENOTEMPTY') throw e; }
    },
  });
  reservations.set(scope, () => {
    checkPool();
    const root = mkdtempSync(join(pool, '.instance-'));
    const marker = join(root, '.use');
    const writer = openSync(marker, 'wx', 0o600);
    let fd, mac, original;
    try { fd = openSync(marker, exclusive); }
    catch (e) { closeSync(writer); throw e; }
    return {
      root,
      beforeSpawn() {
        original = snapshot(root, writer);
        if (identity(fstatSync(fd, { bigint: true }), false) !== original.marker) throw Error('marker_changed');
        return fd;
      },
      // Drop our lock first. The separate non-inherited writer carries no lock.
      launched(child) {
        closeSync(fd);
        try {
          if (!child) return;
          let pid = null;
          try { closeSync(openSync(marker, exclusive)); }
          catch (e) { if (e.code === 'EAGAIN') pid = child.pid ?? null; }
          mac = sign([generation, pid, original]);
          writeFileSync(writer, JSON.stringify({ epoch: generation, pid, mac }));
        } catch {
          // Keep ownership of a successfully spawned child even on receipt write failure.
          // Its close reports cleanupFailed and later generations retain an unsigned root.
          mac = null;
        } finally { closeSync(writer); }
      },
      remove() { return !!mac && collect(root, mac) === 'removed'; },
    };
  });
  return scope;
}
