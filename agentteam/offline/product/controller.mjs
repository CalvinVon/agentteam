// Local trusted operator only. The member adapter never imports this entry point.
import { createHmac, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = join(import.meta.dirname, '..', '.controller');
const ticket = join(home, 'ticket');
const hex = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const validReference = value => typeof value === 'string' && /^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(value);
function check(ok, code = 'intent_unavailable') {
  if (!ok) throw Object.assign(new Error(code), { code });
}

function identity(path, directory = false) {
  const s = lstatSync(path, { bigint: true });
  check(s.uid === BigInt(process.getuid()) && (s.mode & 0o777n) === (directory ? 0o700n : 0o600n)
    && (directory ? s.isDirectory() : s.isFile() && s.nlink === 1n));
  return [s.dev, s.ino, s.birthtimeNs].join('/');
}

function read(path) {
  identity(path);
  const bytes = readFileSync(path);
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  check(bytes.equals(Buffer.from(JSON.stringify(value))));
  return value;
}

// Only publish in a just-created, exclusive directory. A crash can leave a
// reservation, never a readable prefix or a replacement of another intent.
function publish(path, value) {
  const tmp = path + '.partial';
  writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true });
  identity(tmp);
  renameSync(tmp, path);
  check(JSON.stringify(read(path)) === JSON.stringify(value));
}

function stdin(command) {
  const bytes = readFileSync(0);
  let source;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch (error) {
    if (command === 'status' && error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') check(false, 'invalid_request');
    throw error;
  }
  const data = JSON.parse(source);
  check(data && typeof data === 'object' && !Array.isArray(data), 'invalid_request');

  // In valid JSON each top-level member has one colon outside strings.
  // JSON.parse collapses duplicate decoded names, even with different escapes.
  let depth = 0, members = 0, quoted = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === ':' && depth === 1) members++;
  }
  check(members === Object.keys(data).length, 'invalid_request');
  return data;
}

async function main() {
  process.umask(0o077);
  const { release, verifyRuntime } = await import('./version.mjs');
  const { createProject, projectGeneration, createRuntime } = await import('./runtime.mjs');
  verifyRuntime();
  const command = process.argv[2];
  check(process.argv.length === 3 && ['init','save','list','recover','submit','status'].includes(command), 'invalid_request');

  const request = command === 'list' ? undefined : stdin(command);

  function seal(project, ...parts) {
    return createHmac('sha256', project.key).update(JSON.stringify([
      'controller/1', release, identity(home, true), project.projectId, project.roster, ...parts,
    ])).digest('hex');
  }
  if (command === 'init') {
    const members = request;
    check(Object.keys(members).length === 3, 'invalid_members');
    mkdirSync(home, { mode: 0o700 });
    let project;
    try { project = createProject(members); }
    catch (error) {
      rmdirSync(home);
      throw error;
    }
    const reviewers = members.reviewers;
    publish(ticket, { project, reviewers, mac: seal(project, 'ticket', reviewers) });
    return { initialized: true };
  }

  identity(home, true);
  const saved = read(ticket);
  const { project, reviewers, mac } = saved;
  check(mac === seal(project, 'ticket', reviewers), 'wrong_project');
  const valid = ({ recipient, goal, acceptance, content }) => reviewers.includes(recipient)
    && [goal, acceptance, content].every(t => typeof t === 'string' && t.trim() && t.isWellFormed());

  const slot = reference => seal(project, 'reference', reference);
  function recover(name) {
    check(hex(name));
    const dir = join(home, name);
    identity(dir, true);
    const { handle, record } = read(join(dir, 'intent'));
    const { reference, recipient, input, created } = record;
    check(validReference(reference) && slot(reference) === name
      && seal(project, 'intent', record) === handle && record.projectId === project.projectId
      && record.roster === project.roster && valid({ recipient, ...input }));
    return { recipient, input, selection: { reference, handle, created } };
  }

  if (command === 'save') {
    check(Object.keys(request).length === 5 && validReference(request.reference) && valid(request), 'invalid_request');
    projectGeneration(project);
    const { reference, recipient, goal, acceptance, content } = request;
    const record = { projectId: project.projectId, roster: project.roster, created: new Date().toISOString(),
      reference, recipient, input: { operation_id: randomUUID(), goal, acceptance, content } };
    const handle = seal(project, 'intent', record);
    // A partial write reserves the same slot as a finished save.
    const name = slot(reference);
    const dir = join(home, name);
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) {
      if (error.code === 'EEXIST') check(false, 'reference_occupied');
      throw error;
    }
    publish(join(dir, 'intent'), { handle, record });
    return recover(name).selection;
  }
  if (command === 'list') {
    const selections = [];
    let unavailable = 0;
    for (const name of readdirSync(home)) {
      if (name === 'ticket') continue;
      try { selections.push(recover(name).selection); }
      catch { unavailable++; }
    }
    return { selections: selections.sort((a, b) => a.created.localeCompare(b.created)), unavailable };
  }

  const selector = request;
  check(Object.keys(selector).length === 3 && validReference(selector.reference)
    && hex(selector.handle) && typeof selector.created === 'string', 'invalid_request');
  function selected() {
    const intent = recover(slot(selector.reference));
    check(selector.handle === intent.selection.handle && selector.created === intent.selection.created, 'invalid_request');
    return intent;
  }
  const { recipient, input, selection } = selected();
  if (command === 'recover') return selection;
  if (command === 'status') {
    const { submissionStatus } = await import('./project.mjs');
    const result = submissionStatus(project, recipient, input);
    check(JSON.stringify(read(ticket)) === JSON.stringify(saved), 'wrong_project');
    selected();
    return result;
  }
  check(command === 'submit', 'invalid_request');

  const rt = await createRuntime({ project, expectedGeneration: projectGeneration(project) });
  try {
    const ref = rt.sessions.find(s => s.address === recipient);
    check(ref && ref.controllerGeneration === rt.generation, 'recipient_unavailable');
    // Starting the native seats yields control. Recheck the selected private
    // files before passing the already bound input to the business runtime.
    check(JSON.stringify(read(ticket)) === JSON.stringify(saved), 'wrong_project');
    selected();
    const { task_id, delivery_id } = await rt.submitReview(ref, input);
    return { task_id, delivery_id };
  } finally {
    const { receipts } = await rt.close();
    check(receipts.every(r => !r.transitionFailed && r.gateway?.pipesClosed && r.cleanup.exited
      && r.cleanup.removed && r.cleanup.pipeClosed && r.cleanup.turnEvents === 0), 'cleanup_unconfirmed');
  }
}

try {
  console.log(JSON.stringify(await main()));
} catch (error) {
  const known = ['reference_occupied','invalid_request','invalid_members','intent_unavailable','wrong_project','controller_busy',
    'runtime_version_mismatch','stale_generation','binding_invalid','all_revoked','recipient_unavailable',
    'operation_conflict','artifact_changed','delivery_unavailable','member_busy','cleanup_unconfirmed'];
  console.log(JSON.stringify({ error: known.includes(error.code) ? error.code
    : process.argv[2] === 'status' ? 'reconciliation_required' : 'controller_failed' }));
  process.exitCode = 1;
}
