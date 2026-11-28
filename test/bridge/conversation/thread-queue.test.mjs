/**
 * test/bridge/conversation/thread-queue.test.mjs — スレッド単位の割り込み（Esc 相当）制御
 *
 * 純ロジック（spawn なし）。AbortController で「走行中なら abort して最新 runOnce に
 * 入れ替え、終わったら次を走らせる」coalescing single-flight を検証する。
 */
import { describe, it, expect } from 'vitest';
import { runInterruptible, isThreadBusy } from '../../../lib/bridge/conversation/thread-queue.mjs';

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('runInterruptible', () => {
  it('走行中に同一キーが来たら現 signal を abort し、次に最新 runOnce を走らせる', async () => {
    const order = [];
    let signal1;
    let resolve1;
    const p1 = runInterruptible('k', (signal) => {
      signal1 = signal;
      order.push('run1');
      return new Promise((res) => { resolve1 = res; });
    });
    await tick();
    expect(isThreadBusy('k')).toBe(true);
    expect(signal1.aborted).toBe(false);

    const p2 = runInterruptible('k', () => { order.push('run2'); return Promise.resolve(); });
    expect(signal1.aborted).toBe(true); // 走行中の signal が abort された

    resolve1(); // run1 が（中断を受けて）終了
    await Promise.all([p1, p2]);

    expect(order).toEqual(['run1', 'run2']); // 最新 runOnce が後続で走る
    expect(isThreadBusy('k')).toBe(false);
  });

  it('連続割り込みは最新の runOnce だけが残る（coalesce）', async () => {
    const order = [];
    let resolve1;
    const p1 = runInterruptible('k', () => { order.push('run1'); return new Promise((r) => { resolve1 = r; }); });
    await tick();
    const p2 = runInterruptible('k', () => { order.push('run2'); return Promise.resolve(); });
    const p3 = runInterruptible('k', () => { order.push('run3'); return Promise.resolve(); });
    resolve1();
    await Promise.all([p1, p2, p3]);
    expect(order).toEqual(['run1', 'run3']); // run2 は run3 に上書きされる
  });

  it('別キーは並行に走る（互いに abort しない）', async () => {
    let r1;
    let r2;
    let s1;
    let s2;
    const p1 = runInterruptible('a', (s) => { s1 = s; return new Promise((r) => { r1 = r; }); });
    const p2 = runInterruptible('b', (s) => { s2 = s; return new Promise((r) => { r2 = r; }); });
    await tick();
    expect(isThreadBusy('a')).toBe(true);
    expect(isThreadBusy('b')).toBe(true);
    expect(s1.aborted).toBe(false);
    expect(s2.aborted).toBe(false);
    r1();
    r2();
    await Promise.all([p1, p2]);
  });

  it('abort 由来の例外は握り潰す', async () => {
    let reject1;
    const p1 = runInterruptible('k', () => new Promise((_, rej) => { reject1 = rej; }));
    await tick();
    const p2 = runInterruptible('k', () => Promise.resolve());
    reject1(new Error('killed by SIGTERM')); // abort 済みなので throw しない
    await expect(Promise.all([p1, p2])).resolves.toBeDefined();
    expect(isThreadBusy('k')).toBe(false);
  });

  it('abort でない例外は伝播する', async () => {
    await expect(runInterruptible('solo', () => Promise.reject(new Error('real failure'))))
      .rejects.toThrow('real failure');
    expect(isThreadBusy('solo')).toBe(false);
  });
});
