import { runInWorkspace } from './workspace-queue.mjs';
import { acquireWorkspaceLease } from './workspace-lease.mjs';

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const error = new Error('Workspace execution aborted while waiting');
  error.name = 'AbortError';
  throw error;
}

export async function runWorkspaceExecution(workspaceId, runOnce, {
  signal,
  logger,
  executionKey,
  onWaiting,
  waitNoticeMs = 3_000,
  acquireLease = acquireWorkspaceLease,
} = {}) {
  throwIfAborted(signal);
  const metadata = { workspaceId, ...(executionKey && { executionKey }) };

  // 意図: 同じworkspaceでは実行が一件ずつしか進まない（設計 7.1: 同じファイルの同時編集を避ける）。
  // 先行実行が長いと依頼者のSlack画面は最初の進捗文のまま何分も止まり、壊れたと誤解される
   // 待たせている相手が同じprocessの別スレッドか、別processの実行かは依頼者には関係ないため、
  // 理由で分けず「実行が始まらない」で判定する。すぐ始まったときは何も出さない。
  const notifyTimer = onWaiting ? setTimeout(async () => {
    try {
      await onWaiting();
    } catch (error) {
      logger?.warn('Failed to notify workspace waiting', { ...metadata, error: error.message });
    }
  }, waitNoticeMs) : undefined;

  try {
    return await runInWorkspace(workspaceId, async () => {
      throwIfAborted(signal);
      logger?.info('Workspace lease waiting', metadata);
      const lease = await acquireLease(workspaceId);
      clearTimeout(notifyTimer);
      try {
        throwIfAborted(signal);
        lease.startHeartbeat();
        logger?.info('Workspace execution started', metadata);
        return await runOnce();
      } finally {
        lease.stopHeartbeat();
        lease.release();
        logger?.info('Workspace execution completed', metadata);
      }
    });
  } finally {
    clearTimeout(notifyTimer);
  }
}
