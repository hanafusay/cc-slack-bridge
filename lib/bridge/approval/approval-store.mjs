/**
 * approval-store.mjs — Pending approval management (in-memory ordinary approvals).
 *
 * Stores pending approval requests for the Assistant bot's mention approval flow.
 * Ordinary listener approvals stay in memory. Legacy JSON entries remain readable, but
 * direct-job receipts are owned by conversation/direct-receipt-store.
 * TTL: 24 hours for pending approvals.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { acquireFileLockSync } from '../../shared/file-lock.mjs';
import { resolveDataFile } from '../../config/runtime-paths.mjs';

const PENDING_FILE = resolveDataFile('pending-approvals.json');
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const pendingApprovals = new Map();
const deletedLegacyApprovals = new Map();

function isApprovalExpired(entry, now = Date.now()) {
  return now - entry.createdAt > APPROVAL_TTL_MS;
}

/**
 * Save a pending approval.
 * @param {string} id - Approval ID (format: "CHANNEL_ID:MESSAGE_TS")
 * @param {Object} data - Approval data
 */
export function savePendingApproval(id, data) {
  deletedLegacyApprovals.delete(id);
  pendingApprovals.set(id, { ...data, createdAt: Date.now() });
}

/**
 * Get a pending approval by ID.
 * Checks in-memory first, then falls back to file (for cross-process persistence).
 * Returns null if not found or TTL exceeded.
 * @param {string} id
 * @returns {Object|null}
 */
export function getPendingApproval(id) {
  if (deletedLegacyApprovals.has(id)) {
    if (Date.now() - deletedLegacyApprovals.get(id) <= APPROVAL_TTL_MS) return null;
    deletedLegacyApprovals.delete(id);
  }
  let entry = pendingApprovals.get(id);
  if (!entry) {
    try {
      const diskEntry = JSON.parse(readFileSync(PENDING_FILE, 'utf-8'))[id];
      if (diskEntry && !['direct_processing', 'direct_done'].includes(diskEntry.state)) {
        entry = diskEntry;
        pendingApprovals.set(id, entry);
      }
    } catch {
      // ファイルがない or パースエラー
    }
  }

  if (!entry) return null;
  if (isApprovalExpired(entry)) {
    pendingApprovals.delete(id);
    return null;
  }
  return entry;
}


function deleteLegacyFileApproval(id) {
  try {
    mkdirSync(dirname(PENDING_FILE), { recursive: true });
    const lock = acquireFileLockSync(`${PENDING_FILE}.lock`, { timeoutMs: 5_000, retryMs: 10, staleMs: 30_000 });
    try {
      const entries = JSON.parse(readFileSync(PENDING_FILE, 'utf-8'));
      const entry = entries?.[id];
      if (!entry || ['direct_processing', 'direct_done'].includes(entry.state)) return;
      delete entries[id];
      const temporaryFile = `${PENDING_FILE}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(temporaryFile, JSON.stringify(entries, null, 2), 'utf-8');
      renameSync(temporaryFile, PENDING_FILE);
    } finally {
      lock.release();
    }
  } catch {
    // best effort
  }
}

/**
 * Delete a pending approval from memory and remove a legacy ordinary entry from the shared JSON file.
 * @param {string} id
 */
export function deletePendingApproval(id) {
  deletedLegacyApprovals.set(id, Date.now());
  pendingApprovals.delete(id);
  deleteLegacyFileApproval(id);
}

/**
 * Remove expired approvals from memory.
 */
export function cleanupPendingApprovals(now = Date.now()) {
  for (const [id, deletedAt] of deletedLegacyApprovals) {
    if (now - deletedAt > APPROVAL_TTL_MS) deletedLegacyApprovals.delete(id);
  }
  for (const [id, entry] of pendingApprovals) {
    if (isApprovalExpired(entry, now)) pendingApprovals.delete(id);
  }
}

/**
 * Start periodic cleanup of stale approvals (every 30 minutes).
 */
export function startApprovalCleanup() {
  setInterval(cleanupPendingApprovals, 30 * 60 * 1000);
}

/**
 * Update approval state and merge extra data.
 * @param {string} id - Approval ID
 * @param {string} state - New state (e.g. 'awaiting_instruction', 'awaiting_confirm')
 * @param {Object} [extraData] - Additional data to merge
 */
export function updateApprovalState(id, state, extraData = {}) {
  const entry = pendingApprovals.get(id);
  if (!entry) return;
  Object.assign(entry, { state, ...extraData });
  pendingApprovals.set(id, entry);
}

/**
 * Find a pending approval by its notification thread ts in #bot-mentions.
 * @param {string} notifyTs - The ts of the notification message
 * @returns {{ id: string, data: Object } | null}
 */
export function findApprovalByNotifyTs(notifyTs) {
  for (const [id, entry] of pendingApprovals) {
    if (entry.notifyTs === notifyTs) return { id, data: entry };
  }
  return null;
}

// For testing
export { pendingApprovals, deletedLegacyApprovals, APPROVAL_TTL_MS, PENDING_FILE };
