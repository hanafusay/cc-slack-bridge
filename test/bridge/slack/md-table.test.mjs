/**
 * test/bridge/slack/md-table.test.mjs — Markdown の表 → Block Kit table ブロック
 *
 * chat.update 経路で表を等幅コードブロックではなく table ブロックで出すための変換。
 * listener 経路（ストリーミング）は Slack 側が markdown_text を自動変換するので通らない。
 */

import { describe, it, expect } from 'vitest';
import {
  splitMarkdownTables,
  buildTableBlock,
  TABLE_MAX_ROWS,
  TABLE_MAX_COLUMNS,
} from '../../../lib/bridge/slack/md-table.mjs';

const TABLE_MD = [
  '| 項目 | 現行 | 移行先 |',
  '|---|---|---|',
  '| 進捗 | chat.update | appendStream |',
  '| 本文 | section分割 | markdown_text |',
].join('\n');

/** table ブロックのセルからテキストだけ取り出す。 */
function cellTexts(block) {
  return block.rows.map(row => row.map(c => c.elements[0].elements[0]?.text ?? ''));
}

describe('buildTableBlock', () => {
  it('区切り行を落として行と列を組み立てる', () => {
    const block = buildTableBlock(TABLE_MD.split('\n'));
    expect(block.type).toBe('table');
    expect(cellTexts(block)).toEqual([
      ['項目', '現行', '移行先'],
      ['進捗', 'chat.update', 'appendStream'],
      ['本文', 'section分割', 'markdown_text'],
    ]);
  });

  it('セルは rich_text で作る', () => {
    const block = buildTableBlock(TABLE_MD.split('\n'));
    expect(block.rows[0][0]).toEqual({
      type: 'rich_text',
      elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: '項目' }] }],
    });
  });

  it('列数が揃っていない行は空セルで埋める', () => {
    const block = buildTableBlock(['| a | b | c |', '| d |'].join('\n').split('\n'));
    expect(cellTexts(block)).toEqual([['a', 'b', 'c'], ['d', '', '']]);
  });

  it('中央寄せ等の区切り記法も区切り行として落とす', () => {
    const block = buildTableBlock(['| a | b |', '|:--:|---:|', '| 1 | 2 |']);
    expect(cellTexts(block)).toEqual([['a', 'b'], ['1', '2']]);
  });

  it('行数の上限を超えたら null（呼び出し元がコードブロックに畳む）', () => {
    const rows = ['| a |', '|---|', ...Array.from({ length: TABLE_MAX_ROWS + 1 }, (_, i) => `| ${i} |`)];
    expect(buildTableBlock(rows)).toBeNull();
  });

  it('列数の上限を超えたら null', () => {
    const wide = `|${Array.from({ length: TABLE_MAX_COLUMNS + 1 }, (_, i) => ` c${i} `).join('|')}|`;
    expect(buildTableBlock([wide])).toBeNull();
  });

  it('文字数の上限を超えたら null', () => {
    expect(buildTableBlock([`| ${'x'.repeat(10001)} |`])).toBeNull();
  });

  it('中身が無ければ null', () => {
    expect(buildTableBlock(['|---|'])).toBeNull();
  });
});

describe('splitMarkdownTables', () => {
  it('前後の文章と表を分けて並べる', () => {
    const parts = splitMarkdownTables(`まとめます。\n\n${TABLE_MD}\n\n以上です。`);
    expect(parts.map(p => p.type)).toEqual(['text', 'table', 'text']);
    expect(parts[0].text).toContain('まとめます。');
    expect(parts[2].text).toContain('以上です。');
  });

  it('表が無ければテキスト1件だけを返す', () => {
    const parts = splitMarkdownTables('ふつうの本文です。\n2行目。');
    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe('text');
  });

  it('表が複数あればそれぞれ切り出す', () => {
    const parts = splitMarkdownTables(`${TABLE_MD}\n\nあいだの文。\n\n${TABLE_MD}`);
    expect(parts.map(p => p.type)).toEqual(['table', 'text', 'table']);
  });

  it('表だけのときはテキスト断片を挟まない', () => {
    const parts = splitMarkdownTables(TABLE_MD);
    expect(parts.map(p => p.type)).toEqual(['table']);
  });

  it('上限を超える表はテキストのまま残す（従来のコードブロック変換に任せる）', () => {
    const wide = `|${Array.from({ length: TABLE_MAX_COLUMNS + 1 }, (_, i) => ` c${i} `).join('|')}|`;
    const parts = splitMarkdownTables(`まえ\n${wide}\nあと`);
    expect(parts.map(p => p.type)).toEqual(['text']);
    expect(parts[0].text).toContain('c0');
  });

  it('空セルは text 要素を作らない（空文字は Slack が invalid_blocks で弾く）', () => {
    // 見出しの左上が空の表。`| | A | B |` は比較表で普通に書かれる形。
    const block = buildTableBlock(['| | A | B |', '|---|---|---|', '| 概要 | あ | い |']);
    const emptyCell = block.rows[0][0];
    expect(emptyCell.elements[0].elements).toEqual([]);
    // 中身のあるセルは従来どおり text 要素を持つ
    expect(block.rows[0][1].elements[0].elements).toEqual([{ type: 'text', text: 'A' }]);
  });

  it('列数の足りない行を埋めるセルも text 要素を作らない', () => {
    const block = buildTableBlock(['| A | B | C |', '|---|---|---|', '| 1 |']);
    expect(block.rows[1][2].elements[0].elements).toEqual([]);
  });

  it('空文字でも壊れない', () => {
    expect(splitMarkdownTables('')).toEqual([{ type: 'text', text: '' }]);
    expect(splitMarkdownTables(undefined)).toEqual([{ type: 'text', text: '' }]);
  });
});
