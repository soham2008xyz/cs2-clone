// Runs every integration script at once, each in its own process with its own
// server on a free port. The bot matches wait on round timers, not CPU, so running
// the scripts side by side cuts the total to about the time of the slowest one.
// Each script's output is held and printed in one piece when it ends, so logs
// don't interleave. Exits non-zero if any script fails.
//   node scripts/integration-all.mjs
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPTS = ['integration-round.mjs', 'integration-bots.mjs', 'integration-malformed.mjs'];
const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(1);

/** Runs one script; resolves with its name, exit code and combined output. Never rejects. */
function run(name) {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [fileURLToPath(new URL(name, import.meta.url))], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    proc.stdout.on('data', (d) => out.push(d));
    proc.stderr.on('data', (d) => out.push(d));
    proc.on('error', (err) => out.push(Buffer.from(`${err.stack ?? err}\n`)));
    proc.on('close', (code, signal) => {
      const result = { name, code: code ?? 1, signal };
      console.log(`\n===== ${name}: ${result.code === 0 ? 'passed' : 'FAILED'} after ${secs()}s =====`);
      process.stdout.write(Buffer.concat(out));
      resolve(result);
    });
  });
}

const results = await Promise.all(SCRIPTS.map(run));
const failed = results.filter((r) => r.code !== 0);
console.log(`\n===== integration: ${SCRIPTS.length - failed.length}/${SCRIPTS.length} passed in ${secs()}s =====`);
for (const r of failed) console.error(`✗ ${r.name} exited with ${r.signal ?? 'code ' + r.code}`);
process.exitCode = failed.length ? 1 : 0;
