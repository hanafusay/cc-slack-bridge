import { describe, it, expect } from 'vitest';
import { formatJSTIso, formatJSTDate, formatJSTHuman } from '../../lib/shared/datetime.mjs';

describe('lib/shared/datetime.mjs', () => {
  // 固定時刻: 2026-05-09T00:00:00Z (UTC) = 2026-05-09T09:00:00+09:00 (JST)
  const fixedUtc = new Date('2026-05-09T00:00:00Z');

  describe('formatJSTIso', () => {
    it('UTC 0時 → JST 09:00 を ISO + +09:00 で出力', () => {
      expect(formatJSTIso(fixedUtc)).toBe('2026-05-09T09:00:00.000+09:00');
    });

    it('日付境界（UTC 15時 → JST 翌0時）を正しく扱う', () => {
      const utc = new Date('2026-05-09T15:00:00Z');
      expect(formatJSTIso(utc)).toBe('2026-05-10T00:00:00.000+09:00');
    });

    it('数値 (Unix ms) も受け取れる', () => {
      const ms = Date.parse('2026-05-09T00:00:00Z');
      expect(formatJSTIso(ms)).toBe('2026-05-09T09:00:00.000+09:00');
    });

    it('引数なしで現在時刻を JST ISO で返す', () => {
      const result = formatJSTIso();
      expect(result).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+09:00$/);
    });
  });

  describe('formatJSTDate', () => {
    it('UTC 0時 → JST の YYYY-MM-DD を返す', () => {
      expect(formatJSTDate(fixedUtc)).toBe('2026-05-09');
    });

    it('UTC 15時（JST 翌0時）は翌日扱い', () => {
      const utc = new Date('2026-05-09T15:00:00Z');
      expect(formatJSTDate(utc)).toBe('2026-05-10');
    });

    it('UTC 14:59（JST 23:59）は当日扱い', () => {
      const utc = new Date('2026-05-09T14:59:00Z');
      expect(formatJSTDate(utc)).toBe('2026-05-09');
    });
  });

  describe('formatJSTHuman', () => {
    it('toLocaleString ja-JP / Asia/Tokyo を使う', () => {
      // ja-JP の出力形式は 2026/5/9 9:00:00 のような形（環境依存だが timeZone は固定）
      const result = formatJSTHuman(fixedUtc);
      expect(result).toContain('2026');
      expect(result).toContain('5');
      expect(result).toContain('9');
      // JST に変換されているはず（UTC のまま 0:00 にはならない）
      expect(result).not.toMatch(/0:00:00/);
    });
  });
});
