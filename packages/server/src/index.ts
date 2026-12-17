import { startServer } from './app.js';
import { shutdown } from './shutdown.js';

const handle = await startServer();
console.log(`[server] http/ws listening on :${handle.port}`);

let stopping = false;
const onSignal = (signal: NodeJS.Signals): void => {
  if (stopping) {
    console.warn(`[server] ${signal} again, exiting now`);
    process.exit(1);
  }
  stopping = true;
  console.log(`[server] ${signal} received, shutting down`);
  shutdown(handle).then(
    (clean) => {
      if (!clean) console.warn('[server] shutdown timed out, exiting anyway');
      process.exit(0);
    },
    (err: unknown) => {
      console.error('[server] shutdown failed:', err);
      process.exit(1);
    },
  );
};
process.on('SIGTERM', onSignal);
process.on('SIGINT', onSignal);
