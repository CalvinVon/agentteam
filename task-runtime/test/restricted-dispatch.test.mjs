import test from 'node:test';
import assert from 'node:assert/strict';
import { ManagedRpcHost } from '../managed-rpc.mjs';
import { rpcToolsMatch } from '../rpc-receipts.mjs';

test('restricted dispatch requires the reviewed gate, complete evidence, exclusive child and clean inputs', () => {
  const member = { harness: 'omp', address: 'dev' };
  const binding = { member, managed_tool: true, restricted_tools: ['write'], tool_gate_hash: 'reviewed', rpc_pid: 11 };
  const rpc = { managedTool: 'write', child: { pid: 11 } };
  const events = [];
  const facts = Object.fromEntries(['excluded_tools', 'tool:write', 'natural_end', 'user_stop', 'background_stop', 'instruction_stream', 'before_tool', 'session_identity'].map(key => [key, { status: 'confirmed' }]));
  const capability = { verified_tools: ['write'], adapter_hash: 'reviewed', facts };
  const host = new ManagedRpcHost({ rpcBinding: () => binding, pendingInputs: () => ({ snapshot: { events } }) }, new Map([[member.address, rpc]]));
  const eligible = () => host.executionGate(member, { capabilities: { omp: capability } });
  assert.equal(eligible(), true);
  events.push('pending'); assert.equal(eligible(), false); events.pop();
  rpc.child.pid++; assert.equal(eligible(), false); rpc.child.pid--;
  capability.adapter_hash = 'changed'; assert.equal(eligible(), false); capability.adapter_hash = 'reviewed';
  facts.before_tool.status = 'unknown'; assert.equal(eligible(), false);
  assert.equal(rpcToolsMatch([{ name: 'write' }], 'write'), true);
  assert.equal(rpcToolsMatch(['write', 'report_issue'], 'write'), false);
});
