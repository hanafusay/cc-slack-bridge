import { appendFileSync } from 'node:fs';
import { acquireWorkspaceLease } from '../../lib/agent/workspace/workspace-lease.mjs';

const [directory, eventsPath, name] = process.argv.slice(2);
const lease = await acquireWorkspaceLease('assistant', {
  directory, timeoutMs: 2_000, retryMs: 2, staleMs: 100,
});
lease.startHeartbeat();
appendFileSync(eventsPath, `${name}:start\n`);
await new Promise((resolve) => setTimeout(resolve, 40));
appendFileSync(eventsPath, `${name}:end\n`);
lease.release();
