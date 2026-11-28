/**
 * md-table.mjs — Markdown のパイプ記法の表を Block Kit の table ブロックへ変換する（pure functions）
 *
 * 従来は md-to-mrkdwn.mjs の convertTables() が表を等幅コードブロックに畳んでいた。
 * mrkdwn に表の記法が無かったためだが、Slack が table ブロックを出したので置き換える。
 *
 * 対象は chat.update 経路。listener 経路はストリーミングの
 * markdown_text が Slack 側で自動的に table へ変換するので、この層を通さない。
 *
 * Slack API 呼び出しは一切行わない。
 *
 * @see https://docs.slack.dev/reference/block-kit/blocks/table-block/
 */

/** table ブロックの上限。超えたら変換せず元の Markdown のまま返す（呼び出し元がコードブロックに畳む）。 */
export const TABLE_MAX_ROWS = 100;
export const TABLE_MAX_COLUMNS = 20;
export const TABLE_MAX_CHARS = 10000;

/** 表の行っぽいか（先頭が | で、| を2つ以上含む）。 */
function isTableLine(line) {
  return /^\s*\|.*\|/.test(line);
}

/** `|---|:--:|` のような区切り行か。 */
function isSeparatorLine(line) {
  return /^\s*\|[-:\s|]+\|\s*$/.test(line);
}

/** `| a | b |` を ['a','b'] にする。 */
function splitRow(line) {
  return line
    .replace(/^\s*\|/, '')
    .replace(/\|\s*$/, '')
    .split('|')
    .map(cell => cell.trim());
}

/**
 * セル1つぶんの内容を作る。
 * rich_text にしておくと太字やリンクを後から足せる余地が残るが、まずは素のテキストで入れる。
 *
 * 空セルは text 要素を作らず、rich_text_section を空にする。
 * Slack の rich_text の text 要素は1文字以上が必須で、空文字を送るとメッセージ全体が
 * invalid_blocks で弾かれる（2026-08-31 実測: `must be more than 0 characters`）。
 * 見出し左上が空の表（`| | A | B |`）や列数の足りない行の穴埋めで実際に発生し、
 * アシスタントの回答がSlackへ1件も届かなかった。
 */
function buildCell(text) {
  const value = String(text ?? '');
  return {
    type: 'rich_text',
    elements: [{
      type: 'rich_text_section',
      elements: value ? [{ type: 'text', text: value }] : [],
    }],
  };
}

/**
 * 連続した表の行から table ブロックを作る。上限を超えるものは null を返す。
 *
 * @param {string[]} lines - 表を構成する行（区切り行を含んでよい）
 * @returns {object|null} table ブロック、または上限超過で null
 */
export function buildTableBlock(lines) {
  const rows = lines.filter(l => !isSeparatorLine(l)).map(splitRow);
  if (rows.length === 0) return null;

  const columns = Math.max(...rows.map(r => r.length));
  const chars = rows.reduce((sum, r) => sum + r.reduce((s, c) => s + c.length, 0), 0);
  if (rows.length > TABLE_MAX_ROWS || columns > TABLE_MAX_COLUMNS || chars > TABLE_MAX_CHARS) {
    return null;
  }

  return {
    type: 'table',
    // 列数を揃える。足りないセルは空で埋める（Slack は行ごとの列数のばらつきを想定しない）
    rows: rows.map(r => Array.from({ length: columns }, (_, i) => buildCell(r[i] ?? ''))),
  };
}

/**
 * Markdown テキストを「表以外の断片」と「table ブロック」の並びに切り分ける。
 *
 * 表が1つも無ければ `[{ type: 'text', text }]` の1件だけを返すので、呼び出し元は
 * 常に同じ形で扱える。
 *
 * @param {string} text - Markdown テキスト
 * @returns {Array<{type:'text', text:string} | {type:'table', block:object}>}
 */
export function splitMarkdownTables(text) {
  const parts = [];
  const buffer = [];
  const flushText = () => {
    if (buffer.length === 0) return;
    const joined = buffer.join('\n');
    buffer.length = 0;
    if (joined.trim()) parts.push({ type: 'text', text: joined });
  };

  const lines = String(text ?? '').split('\n');
  let i = 0;
  while (i < lines.length) {
    if (!isTableLine(lines[i])) {
      buffer.push(lines[i]);
      i += 1;
      continue;
    }

    const tableLines = [];
    while (i < lines.length && isTableLine(lines[i])) {
      tableLines.push(lines[i]);
      i += 1;
    }

    const block = buildTableBlock(tableLines);
    if (block) {
      flushText();
      parts.push({ type: 'table', block });
    } else {
      // 上限超過。表として扱わず、元の行をそのままテキストへ戻す
      // （呼び出し元の従来変換で等幅コードブロックに畳まれる）
      buffer.push(...tableLines);
    }
  }

  flushText();
  return parts.length > 0 ? parts : [{ type: 'text', text: '' }];
}
