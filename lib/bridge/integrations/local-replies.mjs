import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveRepoRoot } from '../../config/runtime-paths.mjs';

export async function loadReplyHandler(file = join(resolveRepoRoot(), 'local/reply-handler.mjs')) {
  try {
    await stat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const handler = await import(pathToFileURL(file).href);
  for (const name of ['findReply', 'buildContext', 'pendingTasks']) {
    if (typeof handler[name] !== 'function') throw new Error(`Invalid local reply handler: ${name}`);
  }
  return handler;
}

const handler = await loadReplyHandler();
export const findLocalReply = message => handler?.findReply(message) ?? null;
export const buildLocalReplyContext = (task, message) => handler?.buildContext(task, message) ?? '';
export const pendingLocalReplyTasks = () => handler?.pendingTasks() ?? [];
