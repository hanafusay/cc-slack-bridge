import { describe, it, expect, vi } from 'vitest';
import { postWithRetry } from '../../lib/runtime/failure-notify.mjs';

const noSleep = () => Promise.resolve();

describe('postWithRetry', () => {
  it('正常系 → 1回で成功、リトライしない', async () => {
    const postMessage = vi.fn().mockResolvedValue({ ts: '1.1' });
    const result = await postWithRetry('C', 'text', { postMessage, sleepFn: noSleep });
    expect(result).toEqual({ ok: true });
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('一時障害 → リトライして復活', async () => {
    const postMessage = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce({ ts: '1.1' });
    const result = await postWithRetry('C', 'text', { postMessage, sleepFn: noSleep });
    expect(result).toEqual({ ok: true });
    expect(postMessage).toHaveBeenCalledTimes(2);
  });

  it('全リトライ失敗 → ok:false とエラー内容を返す', async () => {
    const postMessage = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const result = await postWithRetry('C', 'text', { postMessage, maxAttempts: 3, sleepFn: noSleep });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('fetch failed');
    expect(result.attempts).toBe(3);
    expect(postMessage).toHaveBeenCalledTimes(3);
  });
});
