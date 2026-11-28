import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dir;
let store;
let receipts;

beforeEach(async () => {
  vi.useRealTimers();
  dir = mkdtempSync(join(tmpdir(), 'approval-store-'));
  process.env.CC_SLACK_BRIDGE_DATA_DIR = dir;
  vi.resetModules();
  store = await import('../../../lib/bridge/approval/approval-store.mjs');
  receipts = await import('../../../lib/bridge/conversation/direct-receipt-store.mjs');
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.CC_SLACK_BRIDGE_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe('approval store', () => {
  it('keeps ordinary approvals process-local and expires them after 24 hours', () => {
    vi.useFakeTimers();
    store.savePendingApproval('C:1', { originalMessage: 'secret', state: 'awaiting_approval' });
    expect(store.getPendingApproval('C:1').originalMessage).toBe('secret');
    expect(existsSync(join(dir, 'pending-approvals.json'))).toBe(false);
    vi.advanceTimersByTime(store.APPROVAL_TTL_MS + 1);
    expect(store.getPendingApproval('C:1')).toBeNull();
    store.deletePendingApproval('C:1');
    expect(existsSync(join(dir, 'pending-approvals.json'))).toBe(false);
  });

  it('reads legacy ordinary approval entries without treating direct receipts as approvals', () => {
    writeFileSync(join(dir, 'pending-approvals.json'), JSON.stringify({
      ordinary: { state: 'awaiting_approval', createdAt: Date.now(), originalMessage: 'legacy' },
      direct: { state: 'direct_done', createdAt: Date.now() },
    }));
    expect(store.getPendingApproval('ordinary').originalMessage).toBe('legacy');
    expect(store.getPendingApproval('direct')).toBeNull();
  });

  it('deletes a legacy ordinary approval without resurrecting it or removing direct receipts', () => {
    const file = join(dir, 'pending-approvals.json');
    writeFileSync(file, JSON.stringify({
      ordinary: { state: 'awaiting_approval', createdAt: Date.now(), originalMessage: 'legacy' },
      direct: { state: 'direct_done', createdAt: Date.now() },
    }));
    expect(store.getPendingApproval('ordinary').originalMessage).toBe('legacy');

    store.deletePendingApproval('ordinary');

    expect(store.getPendingApproval('ordinary')).toBeNull();
    const entries = JSON.parse(readFileSync(file, 'utf8'));
    expect(entries.ordinary).toBeUndefined();
    expect(entries.direct.state).toBe('direct_done');
  });

  it('expires deletion markers without restoring expired legacy approvals', () => {
    vi.useFakeTimers();
    const createdAt = Date.now();
    store.deletePendingApproval('deleted');
    expect(store.deletedLegacyApprovals.size).toBe(1);
    writeFileSync(join(dir, 'pending-approvals.json'), JSON.stringify({
      deleted: { state: 'awaiting_approval', createdAt },
    }));
    expect(store.getPendingApproval('deleted')).toBeNull();
    vi.advanceTimersByTime(store.APPROVAL_TTL_MS + 1);
    store.cleanupPendingApprovals();
    expect(store.deletedLegacyApprovals.size).toBe(0);
    expect(store.getPendingApproval('deleted')).toBeNull();
  });

  it('persists direct receipts through the conversation receipt store and preserves direct_done for DLQ retention', () => {
    vi.useFakeTimers();
    receipts.directReceiptStore.save('C:1', { state: 'direct_done', deliverySucceeded: true }, { requireDisk: true });
    const file = JSON.parse(readFileSync(join(dir, 'pending-approvals.json'), 'utf8'));
    expect(file['C:1'].state).toBe('direct_done');
    vi.advanceTimersByTime(store.APPROVAL_TTL_MS + 1);
    expect(receipts.directReceiptStore.get('C:1').state).toBe('direct_done');
    vi.advanceTimersByTime(receipts.DIRECT_DONE_TTL_MS - store.APPROVAL_TTL_MS);
    expect(receipts.directReceiptStore.get('C:1')).toBeNull();
  });

  it('reads a direct_done receipt written by another process even when memory has an older marker', () => {
    receipts.directReceiptStore.save('C:1', { state: 'direct_processing' }, { requireDisk: true });
    writeFileSync(join(dir, 'pending-approvals.json'), JSON.stringify({
      'C:1': { state: 'direct_done', createdAt: Date.now(), deliverySucceeded: true },
    }));
    expect(receipts.directReceiptStore.get('C:1').state).toBe('direct_done');
    expect(store.getPendingApproval('C:1')).toBeNull();
  });

  it('removes orphaned direct_processing markers at startup regardless of age', () => {
    writeFileSync(join(dir, 'pending-approvals.json'), JSON.stringify({
      old: { state: 'direct_processing', createdAt: 1 },
      done: { state: 'direct_done', createdAt: Date.now() },
    }));
    const logger = { info: vi.fn() };
    expect(receipts.directReceiptStore.cleanupOrphanedProcessing(logger)).toBe(1);
    const file = JSON.parse(readFileSync(join(dir, 'pending-approvals.json'), 'utf8'));
    expect(file.old).toBeUndefined();
    expect(file.done.state).toBe('direct_done');
  });
});

describe('direct receipt store factory', () => {
  it('can be isolated in a temporary file and serializes read-modify-write updates', async () => {
    const file = join(dir, 'receipts.json');
    const memory = new Map();
    const a = receipts.createDirectReceiptStore({ filePath: file, memory });
    const b = receipts.createDirectReceiptStore({ filePath: file, memory });
    await Promise.all([
      Promise.resolve().then(() => a.save('a', { state: 'direct_processing' }, { requireDisk: true })),
      Promise.resolve().then(() => b.save('b', { state: 'direct_done' }, { requireDisk: true })),
    ]);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    expect(data.a.state).toBe('direct_processing');
    expect(data.b.state).toBe('direct_done');
  });

  it('classifies direct_processing as stale only after ten minutes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const r = receipts.createDirectReceiptStore({ filePath: join(dir, 'r.json') });
    expect(r.isStaleProcessing({ state: 'direct_processing', createdAt: 1_000_000 - receipts.STALE_PROCESSING_MS })).toBe(false);
    expect(r.isStaleProcessing({ state: 'direct_processing', createdAt: 1_000_000 - receipts.STALE_PROCESSING_MS - 1 })).toBe(true);
  });
});
