import { requireThat } from '../task-runtime/store.mjs';
import { isDeepStrictEqual as equal } from 'node:util';
import { createHash } from 'node:crypto';
export const binarySha256 = '80203a1d83c9e8ec14ae4089f33adc3cd0d9df1007498cb129f14b2fe811316c';
export const prompt = 'Read my pending inbox once.';
const isolatedText = Object.freeze({
  isolatedDynamicTools: true, environments: Object.freeze([]),
  baseInstructions: 'Respond in plain text.', developerInstructions: 'Read only my inbox count. Do not take action.',
});

const name = 'read_my_inbox';
const description = 'Read my pending inbox. No parameters.';
const parameters = () => ({type:'object', properties:{}, additionalProperties:false});
export function threadParams(cwd) {
  return { cwd, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only', ...isolatedText,
    dynamicTools: [{ name, description, inputSchema: parameters() }] };
}
export function checkLaunch(sha, version, experimental, cwd, params) {
  requireThat(sha === binarySha256 && version === '0.180.0', 'version_mismatch');
  requireThat(experimental === true && !!cwd && equal(params, threadParams(cwd)), 'scope_mismatch');
}
export function checkTools(data) {
  requireThat(data?.tool_choice === 'auto' && equal(data.tools, [
    { type:'function', name, description, parameters: parameters(), strict:false }
  ]), 'tool_mismatch');
}
export function callItem(callId) {
  return { type:'function_call', name, arguments:'{}', call_id:callId };
}

// Actual server request, independent of the HTTP declaration. No model-provided selectors.
export function checkCall(frame, scope) {
  requireThat(Number.isSafeInteger(frame?.id) && frame.id >= 0 && equal(frame, {
    method:'item/tool/call', id:frame.id, params:{ namespace:null, tool:name, arguments:{},
      threadId:scope.threadId, turnId:scope.turnId, callId:scope.callId, supportedResultFormat:'structuredContent' }
  }), 'request_denied');
}

export function checkItem(item, callId, result) {
  const {startedAtMs,completedAtMs,durationMs,...fields} = item ?? {};
  const ms = n => Number.isSafeInteger(n) && n >= 0;
  requireThat(ms(startedAtMs) && (result ? ms(completedAtMs) && ms(durationMs)
    : completedAtMs === null && durationMs === null) && equal(fields, {
    type:'dynamicToolCall', id:callId, tool:name, namespace:null, arguments:{},
    status:result?'completed':'inProgress', success:result?true:null,
    contentItems:result?result.contentItems:null
  }), 'item_denied');
}

// The trusted local controller supplies the original HTTP bytes, never a proposed count.
export function inspectRequest(raw, scope, initial, result) {
  requireThat(Buffer.isBuffer(raw) && raw.length <= 16384, 'invalid_request');
  const data = JSON.parse(raw);
  checkTools(data);
  const { threadId, turnId, sessionId, attemptId, callId } = scope;
  const { input, client_metadata: m } = data;
  requireThat(m?.thread_id === threadId && m.session_id === sessionId && m.turn_id === turnId
    && m.root_turn_id === turnId && data.prompt_cache_key === threadId, 'wrong_turn');
  const meta = JSON.parse(m['x-codex-turn-metadata']);
  requireThat(meta.thread_id === threadId && meta.turn_id === turnId && meta.session_id === sessionId
    && meta.root_turn_id === turnId && meta.sandbox_mode === 'read-only' && meta.sandbox === 'seatbelt'
    && meta.history_initialization === 'new' && meta.request_kind === 'turn', 'wrong_turn');
  requireThat(data.model === 'local-inbox' && data.stream === true && data.store === false
    && Array.isArray(input) && [3,5].includes(input.length), 'invalid_request');
  const messages = [isolatedText.baseInstructions, isolatedText.developerInstructions, prompt].map((text,i) =>
    ({type:'message', id:input[i].id, role:i===2?'user':'developer', content:[{type:'input_text',text}]}));
  requireThat(equal(input.slice(0,3), messages), 'wrong_input');
  const phase = input.length === 3 ? 'initial' : 'tool_result';
  if (phase === 'tool_result') {
    requireThat(result && equal(initial, messages) && equal(input.slice(3), [
      {...callItem(callId), id:'fc_'+attemptId, status:'completed'},
      {type:'function_call_output', id:input[4].id, call_id:callId, output:result.contentItems[0].text},
    ]), 'wrong_result');
  }
  return { phase, messages, bodyHash:createHash('sha256').update(raw).digest('hex') };
}
