import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDirectReceiptStore } from '../../../lib/bridge/conversation/direct-receipt-store.mjs';

const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-error-'));
  dirs.push(dir);
  const filePath = join(dir, 'receipts.json');
  return { filePath, store: createDirectReceiptStore({ filePath }) };
}

describe('direct receipt write failures', () => {
  it.each(['{"existing":', '[]', 'null'])('preserves unreadable or invalid existing data: %s', (content) => {
    const { filePath, store } = fixture();
    writeFileSync(filePath, content);
    expect(() => store.save('new', { state: 'direct_done' }, { requireDisk: true })).toThrow();
    expect(readFileSync(filePath, 'utf8')).toBe(content);
    expect(store.get('new')).toBeNull();
  });
  it('does not replace a path that cannot be read as a file', () => {
    const { filePath, store } = fixture();
    mkdirSync(filePath);
    expect(() => store.save('new', { state: 'direct_done' }, { requireDisk: true })).toThrow();
  });
  it('creates the store only when the file does not exist', () => {
    const { filePath, store } = fixture();
    store.save('new', { state: 'direct_done' }, { requireDisk: true });
    expect(JSON.parse(readFileSync(filePath, 'utf8')).new.state).toBe('direct_done');
  });
});
