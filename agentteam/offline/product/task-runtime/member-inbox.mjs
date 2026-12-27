import { verifyRuntime } from '../version.mjs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { dirname } from 'node:path';

// 可信适配器专用。由签发时登记的进程启动原 CLI，成员字节永不进入参数、环境或凭据。
async function readInbox(path, request, instance) {
  verifyRuntime();
  const dir = dirname(path);
  const child = fork(new URL('./cli.mjs', import.meta.url), ['join-inbox', '--db', path], {
    cwd: dir, env: { HOME: dir, TMPDIR: dir, XDG_STATE_HOME: dir },
    execArgv: ['--no-warnings'], stdio: ['pipe', 'pipe', 'ignore', 'ipc'], timeout: 5000,
  });
  const done = once(child, 'close');
  child.stdin.on('error', () => child.kill());
  let body = '';
  child.stdout.setEncoding('utf8').on('data', chunk => body += chunk);
  child.stdin.end(request);
  child.send(instance);
  const [status] = await done;
  if (status !== 0) throw new Error('inbox_unavailable');
  const { candidates, obligations, executable } = JSON.parse(body);
  if (!Array.isArray(candidates) || !Array.isArray(obligations) || executable !== false) throw new Error('inbox_unavailable');
  return { candidates, obligations, executable: false };
}

// 每条已经核实的会话独占一对字节流。仅可信宿主持有返回的关停函数。
export function serveMemberInbox(input, output, { path, project_id, grant_id, instance }) {
  const request = JSON.stringify({ project_id, grant_id });
  const action = Buffer.from('inbox');
  let closed = false, reading;
  function close() {
    if (closed) return;
    closed = true;
    input.destroy();
    output.end();
  }
  input.once('end', close).once('close', close).once('error', close);
  output.once('close', close).once('error', close);

  async function serve() {
    // 精确匹配 inbox + LF。错误帧丢弃至 LF，不缓存任意长度输入。按连接串行应答。
    let matched = 0;
    for await (const chunk of input) {
      for (const byte of chunk) {
        if (closed) return;
        if (byte !== 10) {
          matched = action[matched] === byte ? matched + 1 : -1;
          continue;
        }
        let reply = { error: 'unsupported_request' };
        if (matched === action.length) {
          reading = readInbox(path, request, instance).catch(() => ({ error: 'inbox_unavailable' }));
          reply = await reading;
          reading = undefined;
        }
        matched = 0;
        if (closed) return;
        if (!output.write(JSON.stringify(reply) + '\n')) await once(output, 'drain');
      }
    }
  }
  serve().then(close, close);
  return async () => {
    close();
    await reading;
  };
}
