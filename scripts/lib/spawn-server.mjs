// Starts the real game server as a child process on a free port (PORT=0) and
// resolves with the port it printed, so integration scripts never collide.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TSX_CLI = fileURLToPath(new URL('../../node_modules/tsx/dist/cli.mjs', import.meta.url));
const ENTRY = 'packages/server/src/index.ts';
// matches packages/server/src/index.ts: `[server] http/ws listening on :<port>`
const READY = /listening on :(\d+)/;

/**
 * @param {{ env?: Record<string, string>, timeoutMs?: number }} [opts]
 * @returns {Promise<{ proc: import('node:child_process').ChildProcess, port: number, tail: string[],
 *   exited: () => { code: number | null, signal: string | null } | null, kill: () => void }>}
 */
export function spawnServer({ env = {}, timeoutMs = 60000 } = {}) {
  // run tsx's CLI with this same node binary (not via npx or PATH): no wrapper
  // cold-start, and kill() reaches the node process that actually holds the port
  const proc = spawn(process.execPath, [TSX_CLI, ENTRY], {
    cwd: ROOT,
    env: { ...process.env, ...env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tail = [];
  let exit = null;
  let stdoutBuf = '';
  let ready = false;
  const kill = () => {
    proc.kill();
    // don't leave a lingering process holding the port
    setTimeout(() => proc.kill('SIGKILL'), 300).unref();
  };

  return new Promise((resolve, reject) => {
    // cold tsx compile on a loaded machine can take well over 15s
    const timer = setTimeout(() => {
      kill();
      reject(new Error(`server did not start within ${timeoutMs}ms\n${tail.join('')}`));
    }, timeoutMs);
    const record = (tag) => (d) => {
      const s = String(d);
      tail.push(s);
      if (tail.length > 40) tail.shift();
      if (tag === 'srv-err' || process.env.VERBOSE) process.stdout.write(`[${tag}] ${s}`);
      if (tag !== 'srv' || ready) return;
      stdoutBuf += s;
      const m = READY.exec(stdoutBuf);
      if (!m) return;
      ready = true;
      stdoutBuf = '';
      clearTimeout(timer);
      resolve({ proc, port: Number(m[1]), tail, exited: () => exit, kill });
    };
    proc.stdout.on('data', record('srv'));
    proc.stderr.on('data', record('srv-err'));
    proc.on('exit', (code, signal) => {
      exit = { code, signal };
      if (ready) return;
      clearTimeout(timer);
      reject(new Error(`server exited before ready (code ${code}, signal ${signal})\n${tail.join('')}`));
    });
  });
}
