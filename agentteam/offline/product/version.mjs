import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const root = import.meta.dirname;
export const release = '49ff4e3c3206987337034ee9910024105187170c203519657983ea7311385efd';
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
function mismatch() {
  throw Object.assign(new Error('runtime_version_mismatch'), { code: 'runtime_version_mismatch' });
}

// The controller pins this loader at installation. Include the loader in live rechecks.
const loader = hash(import.meta.filename);
export function verifyRuntime() {
  if (process.version !== 'v24.19.0' || process.platform !== 'darwin' || process.arch !== 'arm64'
      || hash(import.meta.filename) !== loader) mismatch();
  const bytes = readFileSync(join(root, 'runtime.sha256'));
  if (createHash('sha256').update(bytes).digest('hex') !== release) mismatch();
  for (const line of bytes.toString().trimEnd().split('\n')) {
    const [expected, name] = line.split('  ');
    const file = join(root, name);
    if (realpathSync(file) !== file || hash(file) !== expected) mismatch();
  }
}
verifyRuntime();
