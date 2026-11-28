/**
 * tool-format.mjs — agent の tool_use イベントを Slack 進捗向けの短い説明へ変換する。
 */

/**
 * tool_use ブロックから「何をしているか」が一目で分かる名前と詳細を取り出す。
 *
 * 以前は Read/Write/Edit/Bash/Glob/Grep/Task の7種だけを個別に整形し、それ以外は
 * `Name(...)` と潰していた。MCP ツールや WebSearch 等が増えて「何を呼んだか分からない」
 * 状態になっていたため、代表的な引数キーを順に探す汎用方式にした。
 * どのキーにも当たらなければ、キー名と値の先頭を並べて出す（空振りで `(...)` にしない）。
 *
 * @param {{ name: string, input?: object }} block
 * @returns {{ name: string, detail: string }}
 */
const TOOL_DETAIL_KEYS = [
  'file_path', 'notebook_path', 'path', 'command', 'pattern', 'query',
  'description', 'prompt', 'url', 'skill', 'subagent_type', 'file', 'files',
];

export function describeToolUse({ name, input }, { cwd } = {}) {
  const inp = input || {};
  const shorten = (s) => oneLine(shortenPaths(s, cwd));
  for (const key of TOOL_DETAIL_KEYS) {
    const value = inp[key];
    if (typeof value === 'string' && value.trim()) {
      return { name, detail: shorten(value) };
    }
    if (Array.isArray(value) && value.length > 0) {
      return { name, detail: shorten(value.join(', ')) };
    }
  }
  const keys = Object.keys(inp);
  if (keys.length === 0) return { name, detail: '' };
  return {
    name,
    detail: shorten(keys.map(k => `${k}=${formatValue(inp[k])}`).join(' ')),
  };
}

/**
 * 表示用にパスを短くする。作業ディレクトリ配下は相対パスに、それ以外のホーム配下は `~/` にする。
 *
 * 意図: 絶対パスをそのまま出すと Slack のカード内で折り返して、どこが1件の始まりか
 * 分からなくなる（2026-07-28 スマホ実機で確認）。`/Users/x/Repositories/repo/lib/a.mjs` が
 * `lib/a.mjs` になれば1行に収まる。
 */
export function shortenPaths(text, cwd) {
  let s = String(text);
  if (cwd) {
    const base = cwd.endsWith('/') ? cwd : `${cwd}/`;
    s = s.split(base).join('');
    // ディレクトリそのものを指している場合（末尾スラッシュ無し）も畳む
    s = s.split(cwd).join('.');
  }
  const home = process.env.HOME;
  if (home) {
    const homeBase = home.endsWith('/') ? home : `${home}/`;
    s = s.split(homeBase).join('~/');
  }
  return s;
}

function oneLine(text) {
  const s = String(text).replace(/\s+/g, ' ').trim();
  return s.length <= 180 ? s : `${s.slice(0, 179)}…`;
}

function formatValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return Array.isArray(value) ? `[${value.length}]` : '{…}';
  return String(value).slice(0, 40);
}
