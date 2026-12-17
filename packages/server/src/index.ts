import { startServer } from './app.js';
import { handleShutdownSignals } from './shutdown.js';

const handle = await startServer();
console.log(`[server] http/ws listening on :${handle.port}`);
handleShutdownSignals(handle);
