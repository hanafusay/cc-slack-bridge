/**
 * message-formatter.mjs — Block Kit整形のpure functions
 *
 * execute-and-reply.mjs が持っていた3つの責務（実行・整形・投稿）のうち
 * 「整形」を分離。全投稿パスで統一的に使えるようにする。
 *
 * Slack API呼び出しは一切行わない（pure functions）。
 */

import { mdToMrkdwn } from './md-to-mrkdwn.mjs';
import { splitMarkdownTables } from './md-table.mjs';

const SECTION_LIMIT = 2800; // Slack section block limit is 3000, leave margin
/** context ブロックの mrkdwn 要素の上限（Slack 仕様は 3000）。 */
const CONTEXT_LIMIT = 2800;

/**
 * ターミナルでセッションを巻き取るための resume コマンドを組み立てる pure function。
 * 意図: Slack でなくターミナルで続きをやりたい場面が多いため、完了メッセージに常時掲示する。
 * tmux セッション内で起動する（`tmux new-session -As`: 同名があれば attach、無ければ作成）。
 * セッション名は engine + session ID 先頭8桁で一意化（tmux 名にドットは使えないため uuid 先頭は安全）。
 *
 * @param {Object} params
 * @param {string} [params.engine='claude'] - 'claude' | 'codex'
 * @param {string} [params.cwd] - 作業ディレクトリ（無ければ cd を省略）
 * @param {string} [params.sessionId] - セッション ID（無ければ空文字）
 * @returns {string}
 */
export function buildResumeCommand({ engine = 'claude', cwd, sessionId } = {}) {
  if (!sessionId) return '';
  const inner = engine === 'codex'
    ? `codex resume ${sessionId}`
    : `claude --dangerously-skip-permissions --resume ${sessionId}`;
  const withCd = cwd ? `cd ${cwd} && ${inner}` : inner;
  const tmuxName = `${engine}-${sessionId.slice(0, 8)}`;
  return `tmux new-session -As ${tmuxName} '${withCd}'`;
}

function formatCodexLimit(rateLimits) {
  const primary = rateLimits?.primary;
  if (!primary || typeof primary.used_percent !== 'number') return '';
  const used = primary.used_percent.toFixed(1).replace(/\.0$/, '');
  const windowMinutes = typeof primary.window_minutes === 'number' ? primary.window_minutes : null;
  const windowText = windowMinutes ? `${windowMinutes}m` : 'window';
  return `limit ${used}% / ${windowText}`;
}

/**
 * テキストをSection blockに分割する（共通ロジック）。
 * 2800文字以下ならそのまま、超えたら段落境界で分割。
 *
 * @param {string} text - mrkdwn形式のテキスト
 * @returns {Array} section blocks
 */
function splitIntoSectionBlocks(text) {
  const blocks = [];
  // 空文字・空白のみの section は Slack API が invalid_blocks（text は1文字以上必須）で弾く。
  // 本文がまだ無い進捗表示（ストリーム失効直後のフォールバック等）で通るケースがあるため、
  // ここで block 自体を作らない。section ゼロ件は assembleBlocks 側が処理できる。
  if (!text.trim()) return blocks;
  if (text.length <= SECTION_LIMIT) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text } });
  } else {
    let remaining = text;
    while (remaining.length > 0) {
      if (remaining.length <= SECTION_LIMIT) {
        blocks.push({ type: 'section', text: { type: 'mrkdwn', text: remaining } });
        break;
      }
      // Find last paragraph break within limit
      let splitAt = remaining.lastIndexOf('\n\n', SECTION_LIMIT);
      if (splitAt < 200) splitAt = remaining.lastIndexOf('\n', SECTION_LIMIT);
      if (splitAt < 200) splitAt = SECTION_LIMIT;
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: remaining.slice(0, splitAt) } });
      remaining = remaining.slice(splitAt).replace(/^\n+/, '');
    }
  }
  return blocks;
}

/**
 * 本文の Markdown を Block Kit blocks へ組み立てる（pure）。
 *
 * 表は Block Kit の table ブロックに切り出し、それ以外は従来どおり mrkdwn に変換して
 * section に流す。上限（100行・20列・10,000文字）を超える表は切り出されず、
 * mdToMrkdwn の中の convertTables が等幅コードブロックに畳む（従来の見た目）。
 *
 * listener 経路（ストリーミング）はこの層を通さない。`markdown_text` を渡せば
 * Slack 側が表を table ブロックへ自動変換するため。
 *
 * @param {string} rawMarkdown - 変換前の Markdown
 * @returns {Array} Block Kit blocks
 */
function buildBodyBlocks(rawMarkdown) {
  const blocks = [];
  for (const part of splitMarkdownTables(rawMarkdown)) {
    if (part.type === 'table') {
      blocks.push(part.block);
      continue;
    }
    blocks.push(...splitIntoSectionBlocks(mdToMrkdwn(part.text)));
  }
  return blocks;
}

/**
 * 完了フッターの1行テキストを組み立てる（pure）。
 * formatFinalBlocks（chat.update 経路）と formatStopStreamBlocks（ストリーミング経路）で共用する。
 *
 * @returns {string} 例: "🔧 12 tools · 34.5s · API換算$0.123 · sonnet · effort:high"
 */
export function buildFooterText({ toolCount, durationMs, cost, model, effort, engine = 'claude', rateLimits, includeToolCount = true }) {
  const seconds = durationMs / 1000;
  const durationStr = seconds < 60 ? `${seconds.toFixed(1)}s` : `${(seconds / 60).toFixed(1)}min`;
  // ストリーミング経路はツール数をカードの見出し（`🔧 N tools`）に出すため、
  // フッターでは重複させない（表示領域の節約）。
  const parts = includeToolCount ? [`🔧 ${toolCount} tools`, durationStr] : [durationStr];
  if (engine === 'codex') {
    parts.push('codex');
    parts.push(`model:${model || 'default'}`);
    if (effort) parts.push(`effort:${effort}`);
    const limitText = formatCodexLimit(rateLimits);
    if (limitText) parts.push(limitText);
  } else {
    parts.push(`API換算$${cost?.toFixed(3) ?? '0.000'}`);
    if (model) parts.push(model);
    if (effort) parts.push(`effort:${effort}`);
  }
  return parts.join(' · ');
}

/**
 * resume コマンド / エンジン切替の overflow 要素を組み立てる（pure）。
 * sessionId が無ければ null。
 *
 * 押されたときのハンドラは lib/bridge/conversation/resume-reveal.mjs（action_id: result_actions）。
 * section の accessory としても actions ブロックの element としても同じ形で使える。
 */
export function buildResultOverflow({ sessionId, engine = 'claude' }) {
  if (!sessionId) return null;
  const nextEngineLabel = engine === 'codex' ? 'Claude' : 'Codex';
  return {
    type: 'overflow',
    action_id: 'result_actions',
    options: [
      {
        text: { type: 'plain_text', text: '↩️ resume コマンド', emoji: true },
        value: `resume:${engine}:${sessionId}`.slice(0, 75),
      },
      {
        text: { type: 'plain_text', text: `🔁 ${nextEngineLabel}に切替`, emoji: true },
        value: 'switch_engine',
      },
    ],
  };
}

/**
 * 進捗表示のBlock Kit blocksを組み立てる。
 *
 * @param {Object} params
 * @param {string} params.thinkingText - 進捗テキスト（例: 🤖 確認しています...）
 * @param {string[]} [params.msgSteps=[]] - 💬 メッセージステップ（直近2件を表示）
 * @param {string[]} [params.toolSteps=[]] - 🔧 ツール呼び出し（直近3件を表示）
 * @returns {Array} Block Kit blocks
 */
export function formatProgressBlocks({ thinkingText, msgSteps = [], toolSteps = [] }) {
  const blocks = [
    { type: 'context', elements: [{ type: 'mrkdwn', text: thinkingText }] },
  ];

  const contextLines = [];
  for (const m of msgSteps.slice(-2)) {
    contextLines.push(`💬 ${m.slice(0, 80)}`);
  }
  for (const t of toolSteps.slice(-3)) {
    contextLines.push(t);
  }
  if (contextLines.length > 0) {
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: contextLines.join('\n') }],
    });
  }

  return blocks;
}

/**
 * 中間テキストを context 1つぶんの mrkdwn にまとめる（pure）。
 *
 * 新しいものを優先し、上限に収まらない古い側から落とす。context は「いま何が起きたか」の
 * 経過なので、切るなら遠い過去からという判断。
 *
 * @param {string[]} texts - 中間テキスト（Markdown）
 * @param {number} [limit=CONTEXT_LIMIT]
 * @returns {string} mrkdwn
 */
export function joinIntermediateText(texts, limit = CONTEXT_LIMIT) {
  const kept = [];
  let used = 0;
  for (const raw of [...texts].reverse()) {
    const line = mdToMrkdwn(String(raw ?? '').trim());
    if (!line) continue;
    if (used + line.length + 2 > limit) {
      kept.unshift('…（前の経過は省略）');
      break;
    }
    kept.unshift(line);
    used += line.length + 2;
  }
  return kept.join('\n\n');
}

/**
 * 「中間（薄い灰色）→ 本文 → 区切り → フッター（薄い灰色）」の並びを組み立てる（pure）。
 *
 * 完了メッセージのレイアウトはこの1箇所で持つ。呼び出し側は素材（先頭に足すブロック・
 * 中間テキスト・本文・フッター文字列）を決めるだけにする。
 *
 * overflow（resume / エンジン切替）は本文の最初の section の accessory に付けて右上に畳む。
 * 本文が表だけで section が1つも無いときは、フッターを section にして受け止める
 * （小さい灰色ではなくなるが、メニューが消えるよりはよい）。
 */
function assembleBlocks({ leading = [], intermediateText, bodyRaw, footerText, sessionId, engine = 'claude' }) {
  const blocks = [...leading];

  if (intermediateText) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: intermediateText }] });
  }

  const bodyBlocks = buildBodyBlocks(bodyRaw);
  const overflow = buildResultOverflow({ sessionId, engine });
  const firstSection = bodyBlocks.find(b => b.type === 'section');
  if (overflow && firstSection) {
    firstSection.accessory = overflow;
  }
  blocks.push(...bodyBlocks);

  blocks.push({ type: 'divider' });
  if (overflow && !firstSection) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: footerText }, accessory: overflow });
  } else {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: footerText }] });
  }

  return blocks;
}

/**
 * ストリーミング完了後、chat.update でメッセージ全体を組み直すための blocks（pure）。
 *
 * 意図: ストリーミング中は本文の見た目を落とせない。Slack に送れる chunk は
 * markdown_text / task_update / plan_update の3種だけで、markdown_text は必ず通常の本文
 * （rich_text）になる。小さい灰色は context ブロックの表現で、chat.stopStream の blocks は
 * 「末尾に追加」しかできないため途中の本文には使えない。
 * 流し終えたあとは普通のメッセージなので、chat.update でブロックを組み替えられる。ここで
 * 中間テキストとフッターを context へ落とし、overflow を本文右上へ戻す。
 *
 * @param {Object} params
 * @param {Object} [params.card] - 先頭に残すツールカード（task_card ブロック）
 * @param {string[]} [params.texts] - ストリームに流した本文（最後の1件が最終出力）
 * @param {string} [params.resultText] - 本文が1度も流れなかったときの保険
 * @returns {Array} Block Kit blocks
 */
export function formatRebuildBlocks({ card, texts = [], resultText, toolCount, durationMs, cost, isError = false, errorDetail, model, effort, engine = 'claude', rateLimits, sessionId }) {
  const lastRaw = texts.length > 0 ? texts[texts.length - 1] : (resultText || '(no output)');
  const bodyRaw = isError
    ? `${lastRaw}\n\n❌ ${(errorDetail?.slice(0, 500) || 'error')}`
    : lastRaw;

  return assembleBlocks({
    leading: card ? [card] : [],
    intermediateText: texts.length > 1 ? joinIntermediateText(texts.slice(0, -1)) : '',
    bodyRaw,
    // ツール数はカードの見出し（🔧 N tools）が持つので、カードがあるときは重複させない
    footerText: buildFooterText({ toolCount, durationMs, cost, model, effort, engine, rateLimits, includeToolCount: !card }),
    sessionId,
    engine,
  });
}

/**
 * ストリーム失効後の進捗表示用（pure）。
 *
 * 意図: chat.startStream で開いたストリームは開始から約5分で Slack 側に閉じられ、以降の
 * chat.appendStream は失敗する（2026-08-06 実測）。失効を検知したら、ストリーミング導入前と
 * 同じ chat.update による進捗更新へフォールバックさせる。完了後の組み直し
 * （formatRebuildBlocks）と同じ並び（カード → 中間 context → 本文 → divider → フッター）に
 * することで、失効の前後で見た目が変わらないようにする。フッターだけは実行メトリクスではなく
 * 「考え中」表示にする（進捗中は resume メニューも出さない）。
 *
 * @param {Object} params
 * @param {Object} [params.card] - 先頭に残すツールカード（task_card ブロック）
 * @param {string[]} [params.texts] - ここまでに記録した本文（最後の1件が「進行中の本文」）
 * @param {string} params.thinkingText - フッターに出す「考え中」テキスト
 * @returns {Array} Block Kit blocks
 */
export function formatFallbackProgressBlocks({ card, texts = [], thinkingText }) {
  return assembleBlocks({
    leading: card ? [card] : [],
    intermediateText: texts.length > 1 ? joinIntermediateText(texts.slice(0, -1)) : '',
    bodyRaw: texts.at(-1) || '',
    footerText: thinkingText,
  });
}

/**
 * 完了メッセージのBlock Kit blocksを組み立てる。
 *
 * @param {Object} params
 * @param {string[]} params.messages - 全アシスタントメッセージ（中間 + 最終）
 * @param {number} params.toolCount - ツール呼び出し回数
 * @param {number} params.durationMs - 実行時間（ミリ秒）
 * @param {number} [params.cost] - API換算コスト（ドル）
 * @param {boolean} [params.isError=false] - エラーかどうか
 * @param {string} [params.errorDetail] - エラー詳細テキスト
 * @param {string} [params.model] - 使用モデル名
 * @param {string} [params.effort] - effortレベル
 * @param {string} [params.engine='claude'] - 実行エンジン（claude | codex）
 * @param {Object} [params.rateLimits] - Codex rate limit usage
 * @param {string} [params.sessionId] - セッション ID（resume コマンド表示用）
 * @returns {Array} Block Kit blocks
 */
export function formatFinalBlocks({ messages, toolCount, durationMs, cost, isError = false, errorDetail, model, effort, engine = 'claude', rateLimits, sessionId }) {
  const lastMessageRaw = messages.length > 0
    ? messages[messages.length - 1]
    : '(no output)';

  const bodyRaw = isError
    ? `${lastMessageRaw}\n\n❌ ${(errorDetail?.slice(0, 500) || 'error')}`
    : lastMessageRaw;

  return assembleBlocks({
    // 中間は各メッセージの冒頭1行だけを最大5件。進捗の名残なので短く畳む
    intermediateText: messages.length > 1
      ? messages.slice(0, -1).map(m => m.split('\n')[0].slice(0, 100)).slice(-5).join('\n')
      : '',
    bodyRaw,
    footerText: buildFooterText({ toolCount, durationMs, cost, model, effort, engine, rateLimits }),
    sessionId,
    engine,
  });
}

/**
 * ストリーミング完了時（chat.stopStream）に本文の末尾へ足す blocks を組み立てる。
 *
 * chat.stopStream の `blocks` は「メッセージ末尾に追加」される仕様のため、本文そのものは
 * markdown_text として流し、ここではフッターと操作メニューだけを返す。
 * overflow を本文 section の accessory（＝右上）に置けないので、actions ブロックに移している。
 *
 * @param {Object} params - formatFinalBlocks と同じ指標群
 * @returns {Array} Block Kit blocks
 */
export function formatStopStreamBlocks({ toolCount, durationMs, cost, isError = false, errorDetail, model, effort, engine = 'claude', rateLimits, sessionId }) {
  const blocks = [];

  if (isError) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `❌ ${(errorDetail?.slice(0, 500) || 'error')}` },
    });
  }

  // ツール数はカードの見出しが持つのでフッターには出さない
  const footerText = buildFooterText({ toolCount, durationMs, cost, model, effort, engine, rateLimits, includeToolCount: false });
  const overflow = buildResultOverflow({ sessionId, engine });

  blocks.push({ type: 'divider' });

  // overflow を持てるのは section の accessory だけ（context は非対応）。メニューを右端の
  // 小さな「⋯」に畳むため、フッターは section で出す。sessionId が無いときだけ context
  // （小さい灰色）で出せるので、そのときは小さいまま。
  if (overflow) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: footerText },
      accessory: overflow,
    });
  } else {
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: footerText }],
    });
  }

  return blocks;
}
