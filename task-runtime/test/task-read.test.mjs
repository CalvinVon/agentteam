import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tasks.test.mjs';
import { readTask, readIssues } from '../task-read.mjs';

test('first task discovery is scoped to assignments and never returns private task material', t => {
  const f = fixture(t), p = f.s.get('project','project');
  const list = (actor, fields) => readTask(f.s, p, 'show', { actor, include_tasks: true, ...fields }).tasks;
  assert.deepEqual(list(f.pm), []);
  assert.throws(() => readTask(f.s, p, 'context', { actor: f.pm }), /task_id_required/);
  const task = f.create('A');
  assert.throws(() => f.create('A'), /conflict/);
  f.s.put('task','B',{ ...task, task_id: 'B', goal: 'private', owner: f.pm.address, responsible: f.pm.address });
  f.s.put('task','C',{ ...task, task_id: 'C', project_id: 'another' });
  assert.deepEqual(list(f.dev).map(t => t.task_id), ['A']);
  for (const actor of [f.pm, f.qa]) assert.deepEqual(list(actor).map(t => t.task_id), ['A', 'B']);
  assert.equal(list(f.qa)[0].goal, task.goal);
  assert.equal(list(f.qa)[0].contract, undefined);
  assert.equal(list(f.qa)[0].source, undefined);
  for (const fields of [{ audit: 'inputs' }, { own_deliveries: true }, { task_id: 'B' }, { project_id: 'another' }])
    assert.throws(() => list(f.dev, fields), /task_list_scope/);
});

test('owner, reviewer and parent receive their assigned input projections', t => {
  const f = fixture(t);
  f.create('A'); f.create('B');
  const p = f.s.get('project', 'project');
  for (const [id, task_id] of [['first','A'],['second','B'],['idle',null]])
    f.s.put('native-event', id, { project_id: 'project', task_id, kind: 'input', text: id, member: f.dev });
  const query = (command, actor, fields) => readTask(f.s, p, command, { actor, ...fields });
  for (const [task_id, expected] of [['B','second'],['A','first']]) {
    const packet = query('context', f.dev, { task_id });
    assert.deepEqual(packet.native_inputs.map(e => e.text), [expected]);
    assert.deepEqual(query('show', f.dev, { task_id, native_inputs: true }).events, packet.native_inputs);
    assert.deepEqual(query('context', f.qa, { packet }).context.native_inputs, []);
  }
  assert.deepEqual(query('show', f.pm, { audit: 'inputs', purpose: 'synthetic reconciliation', operation_id: 'audit' }).map(e => e.text).sort(), ['first','idle','second']);
  assert.equal(f.s.get('read-audit','audit').actor.address, f.pm.address);
});

test('refresh after reassignment rejects former owner and excludes prior session originals', t => {
  const f = fixture(t); f.create('A'); const project = f.s.get('project','project');
  f.s.put('native-event','original',{project_id:'project',task_id:'A',kind:'input',member:f.dev,text:'private original'});
  const packet = readTask(f.s,project,'context',{task_id:'A',actor:f.dev});
  const task = f.s.get('task','A'); task.owner = f.pm.address; task.responsible = f.pm.address; f.s.put('task','A',task);
  assert.throws(() => readTask(f.s,project,'context',{packet,actor:f.dev}), /task_read_scope/);
  const refreshed = readTask(f.s,project,'context',{packet,actor:f.pm});
  assert.equal(refreshed.stale,true); assert.deepEqual(refreshed.context.native_inputs,[]);
});

test('reviewer issue summary cannot match or return a private entry body', t => {
  const f = fixture(t); f.create(); const project = f.s.get('project','project');
  f.call('issue-create',{expected_revision:0,issue_id:'i',entry_id:'e',title:'Failure',type:'question',owner:f.dev.address,source:'qa:source',source_identity:'qa:owner',source_event_ref:'event:1',source_problem_key:'one',body:'private needle',summary:{background:'observed',cause:'unknown',design:'',result:''},task_ids:['task']});
  const req = {project_id:'project',task_id:'task',actor:f.qa};
  assert.deepEqual(readIssues(f.s,project,'issue-list',{...req,keyword:'needle'}).issues,[]);
  assert.deepEqual(readIssues(f.s,project,'issue-show',{...req,issue_id:'i'}).entries,[]);
  assert.equal(readIssues(f.s,project,'issue-show',{...req,actor:f.dev,issue_id:'i'}).entries[0].body,'private needle');
});
