import { createHash, createPublicKey, verify } from 'node:crypto';
import { requireThat, sameIdentity } from './store.mjs';

// RFC 8785 使用 ECMAScript 数字序列化和 UTF-16 键排序；拒绝非 I-JSON 字符串。
function validString(text) {
  for (let n = 0; n < text.length; n++) {
    const code = text.charCodeAt(n);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++n);
      requireThat(next >= 0xdc00 && next <= 0xdfff, 'denied');
    } else requireThat(code < 0xdc00 || code > 0xdfff, 'denied');
  }
  return text;
}

export function canonicalJSON(value) {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') { requireThat(Number.isFinite(value), 'denied'); return JSON.stringify(value); }
  if (typeof value === 'string') return JSON.stringify(validString(value));
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`;
  requireThat(value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)), 'denied');
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(validString(key))}:${canonicalJSON(value[key])}`).join(',')}}`;
}
export const controlDigest = value => createHash('sha256').update(canonicalJSON(value)).digest('hex');

// JSON.parse 会吞掉重复键；票据必须在原始 JSON 字节上严格解析。
export function strictJSON(text) {
  requireThat(typeof text === 'string' && Buffer.byteLength(text) <= 65536, 'denied');
  let at = 0;
  const space = () => { while (/[\x20\t\r\n]/.test(text[at] ?? '') && at < text.length) at++; };
  function value(depth = 0) {
    requireThat(depth <= 64, 'denied'); space();
    const char = text[at];
    if (char === '"') {
      const match = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.exec(text.slice(at));
      requireThat(match, 'denied'); at += match[0].length; return validString(JSON.parse(match[0]));
    }
    if (char === '{' || char === '[') {
      const object = char === '{', result = object ? Object.create(null) : [], keys = new Set();
      at++; space();
      if (text[at] === (object ? '}' : ']')) { at++; return result; }
      while (true) {
        if (object) {
          space(); requireThat(text[at] === '"', 'denied'); const key = value(depth + 1);
          requireThat(!keys.has(key), 'denied'); keys.add(key); space(); requireThat(text[at++] === ':', 'denied');
          result[key] = value(depth + 1);
        } else result.push(value(depth + 1));
        space(); const next = text[at++];
        if (next === (object ? '}' : ']')) return result;
        requireThat(next === ',', 'denied');
      }
    }
    const literal = /^(true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(at));
    requireThat(literal, 'denied'); at += literal[0].length;
    const parsed = JSON.parse(literal[0]); requireThat(typeof parsed !== 'number' || Number.isFinite(parsed), 'denied'); return parsed;
  }
  const result = value(); space(); requireThat(at === text.length, 'denied'); return result;
}

const string = value => typeof value === 'string' && value.length > 0;
function fields(value, expected) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key)), 'denied');
}
function identity(value) {
  fields(value, ['machine', 'core_id', 'address', 'created_ms', 'harness', 'session_id']);
  requireThat(['machine', 'core_id', 'address', 'harness', 'session_id'].every(key => string(value[key]))
    && Number.isSafeInteger(value.created_ms) && value.created_ms >= 0, 'denied');
}
function database(value) {
  fields(value, ['realpath', 'dev', 'ino']);
  requireThat(string(value.realpath) && Number.isSafeInteger(value.dev) && value.dev >= 0
    && Number.isSafeInteger(value.ino) && value.ino >= 0, 'denied');
}
function decoded(value) {
  requireThat(string(value) && /^[A-Za-z0-9_-]+$/.test(value), 'denied');
  const bytes = Buffer.from(value, 'base64url');
  requireThat(bytes.toString('base64url') === value, 'denied'); return bytes;
}

// authority 是受保护的宿主提供方，独立于请求及 source；当前无生产适配。
// 合成调用可替换该外部来源；验签、匹配、时效和撤销检查始终由候选执行。
export async function verifyLeaderGrant(request, { authority, host, now = Date.now } = {}) {
  requireThat(typeof authority?.lookup === 'function', 'authority_unavailable');
  const scope = { 'leader-inspect': 'inspect', 'leader-offer': 'offer', 'leader-accept': 'transfer', 'leader-receipt': 'receipt', 'member-calibrate': 'calibrate' }[request?.command];
  requireThat(request?.v === 1 && string(request.project_id) && scope, 'denied');
  fields(request.grant, ['key_id', 'payload_b64url', 'signature_b64url']);
  requireThat(string(request.grant.key_id), 'denied');
  const registration = await authority.lookup(request.grant.key_id);
  requireThat(registration, 'denied');
  const bytes = decoded(request.grant.payload_b64url), signature = decoded(request.grant.signature_b64url);
  requireThat(signature.length === 64, 'denied');
  let payload, key;
  try {
    payload = strictJSON(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    key = createPublicKey(registration.public_key);
  } catch { requireThat(false, 'denied'); }
  requireThat(key.asymmetricKeyType === 'ed25519'
    && verify(null, Buffer.concat([Buffer.from('herdr-lr-v1\0', 'ascii'), bytes]), key, signature), 'denied');
  const write = ['offer', 'transfer'].includes(scope);
  fields(payload, ['v', 'grant_id', 'scope', 'project_id', 'core_id', 'database_identity', 'authority_generation', 'subject', 'issued_at', 'expires_at',
    ...(write ? ['operation_id', 'mode', 'old_parent', 'new_parent', 'expected_revision', 'expected_epoch', 'member_plan_sha256'] : []),
    ...(scope === 'calibrate' ? ['operation_id', 'mode', 'parent', 'expected_revision', 'control_epoch', 'request_sha256'] : [])]);
  identity(payload.subject); database(payload.database_identity);
  requireThat(payload.v === 1 && string(payload.grant_id) && payload.scope === scope && payload.project_id === request.project_id
    && registration.key_id === request.grant.key_id && registration.project_id === payload.project_id
    && registration.core_id === payload.core_id && canonicalJSON(registration.database_identity) === canonicalJSON(payload.database_identity)
    && Array.isArray(registration.allowed_scopes) && registration.allowed_scopes.includes(scope), 'denied');
  requireThat(Number.isSafeInteger(payload.authority_generation) && payload.authority_generation === registration.authority_generation
    && !registration.revoked_grant_ids?.includes(payload.grant_id), 'revoked');
  const time = now();
  requireThat([time, payload.issued_at, payload.expires_at, registration.valid_from, registration.valid_until].every(Number.isSafeInteger)
    && payload.issued_at <= time && payload.issued_at >= registration.valid_from
    && payload.expires_at > payload.issued_at && payload.expires_at <= registration.valid_until, 'denied');
  requireThat(time < payload.expires_at && time < registration.valid_until, 'expired');
  requireThat(typeof host?.subject === 'function', 'host_unsupported');
  const subject = await host.subject(request);
  requireThat(sameIdentity(subject, payload.subject) && subject.core_id === payload.core_id && subject.machine === 'local', 'identity_mismatch');
  if (write) {
    requireThat(['omp', 'codex'].includes(subject.harness), 'host_unsupported');
    identity(payload.old_parent); identity(payload.new_parent);
    requireThat(string(payload.operation_id) && ['online', 'exited'].includes(payload.mode)
      && Number.isSafeInteger(payload.expected_revision) && payload.expected_revision > 0
      && Number.isSafeInteger(payload.expected_epoch) && payload.expected_epoch >= 0
      && typeof payload.member_plan_sha256 === 'string' && /^[a-f0-9]{64}$/.test(payload.member_plan_sha256)
      && payload.operation_id === request.operation_id && payload.mode === request.mode
      && payload.expected_revision === request.expected_revision && payload.expected_epoch === request.expected_epoch
      && controlDigest(request.member_plan) === payload.member_plan_sha256
      && canonicalJSON(payload.old_parent) === canonicalJSON(request.old_parent) && canonicalJSON(payload.new_parent) === canonicalJSON(request.new_parent)
      && [payload.old_parent, payload.new_parent].every(member => member.core_id === payload.core_id && member.machine === 'local')
      && sameIdentity(subject, scope === 'offer' ? payload.old_parent : payload.new_parent)
      && (scope !== 'offer' || payload.mode === 'online'), 'denied');
  }
  if (scope === 'calibrate') {
    identity(payload.parent);
    const { grant, receipt_grant, ...business } = request;
    requireThat(['omp', 'codex'].includes(subject.harness), 'host_unsupported');
    requireThat(string(payload.operation_id) && ['adopted', 'admit'].includes(payload.mode)
      && Number.isSafeInteger(payload.expected_revision) && payload.expected_revision > 0
      && Number.isSafeInteger(payload.control_epoch) && payload.control_epoch >= 0
      && payload.operation_id === request.operation_id && payload.mode === request.mode
      && payload.expected_revision === request.expected_revision && payload.control_epoch === request.control_epoch
      && payload.request_sha256 === controlDigest(business) && sameIdentity(payload.parent, subject), 'denied');
  }
  return { payload, subject, registration };
}
