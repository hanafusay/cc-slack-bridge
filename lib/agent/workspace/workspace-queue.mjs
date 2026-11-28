const tails = new Map();
const counts = new Map();

export function isWorkspaceBusy(workspaceId) {
  return (counts.get(workspaceId) || 0) > 0;
}

export async function runInWorkspace(workspaceId, runOnce) {
  const previous = tails.get(workspaceId);
  counts.set(workspaceId, (counts.get(workspaceId) || 0) + 1);
  let release;
  const turn = new Promise((resolve) => { release = resolve; });
  const tail = turn;
  tails.set(workspaceId, tail);
  if (previous) await previous.catch(() => {});
  try {
    return await runOnce();
  } finally {
    release();
    const remaining = (counts.get(workspaceId) || 1) - 1;
    if (remaining === 0) {
      counts.delete(workspaceId);
      if (tails.get(workspaceId) === tail) tails.delete(workspaceId);
    } else {
      counts.set(workspaceId, remaining);
    }
  }
}
