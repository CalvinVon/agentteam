import { mkdtempSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { Collector } from '../collector.mjs';

export const call = (id, name, args, at = 1000) => ({ id: `entry:${id}`, type: 'message', timestamp: at, message: { role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }] } });
export const result = (id, value, at = 1001, isError = false) => ({ id: `result:${id}`, type: 'message', timestamp: at, message: { role: 'toolResult', toolCallId: id, toolName: 'bash', content: [{ type: 'text', text: JSON.stringify(value) }], isError } });
export function fixture(records = [], format = 'omp') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-obs-test-'))), path = join(root, 'source.jsonl');
  writeFileSync(path, records.map(x => JSON.stringify(x)).join('\n') + (records.length ? '\n' : ''));
  const source = { id: 'local', path, format, team: 'isolation', session: 'session-1', terminal: 't1', role: 'developer', roleFrom: 0 };
  const db = join(root, 'ledger.sqlite'); let store = new Store(db), collector = new Collector(store, { sources: [source] });
  return { root, source, db, get store() { return store; }, get collector() { return collector; }, restart() { collector.close(); store.close(); store = new Store(db); collector = new Collector(store, { sources: [source] }); }, close() { collector.close(); store.close(); rmSync(root, { recursive: true, force: true }); } };
}
