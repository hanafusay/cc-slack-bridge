import { appendFileSync } from 'node:fs';
import { acquireFileLock, acquireFileLockSync } from '../../lib/shared/file-lock.mjs';

const [lockPath, eventsPath, name, mode] = process.argv.slice(2);
const acquire = mode === 'sync' ? acquireFileLockSync : acquireFileLock;
const lock = await acquire(lockPath, { timeoutMs: 2_000, retryMs: 1, staleMs: 1 });
appendFileSync(eventsPath, `${name}:start\n`);
await new Promise((resolve) => setTimeout(resolve, 30));
appendFileSync(eventsPath, `${name}:end\n`);
lock.release();
