/**
 * stream-reply.mjs — Slack ストリーミング API（chat.startStream / appendStream / stopStream）への薄いラッパ
 *
 * 自前実装していた「進捗バブルを chat.update で 1500ms ごとに書き換える」方式を、
 * Slack 公式のストリーミングに載せ替えるための層。
 *
 * 責務の分割:
 *   - createChunkBuilder(): runSkill の onProgress({ text, toolCalls }) を chunk 配列へ変換する純粋関数群。
 *     Slack にも WebClient にも依存しないので、テストはトークン無しで回せる。
 *   - createStreamReply(): 上を実際の ChatStreamer に流し込む I/O 層。
 *
 * chunk の対応（@slack/types の AnyChunk）:
 *   - task_update   … ツール呼び出し1件＝カード1枚。status で in_progress → complete と遷移する。
 *                     引数は details ではなく title に畳み込んで1行に収める（`Bash(npm test)`）。
 *                     着手直後にも1枚出して「動き出した」ことを即座に見せる（下記）
 *   - markdown_text … アシスタントの本文。到着順に追記される
 *
 * `plan_update` は使わない。実機で投げるとメッセージにブロックが生成されず（2026-07-28 検証）、
 * 着手直後が空バブルになってしまうため、代わりに task_update のカードで受付を示す。
 *
 * markdown_text は標準 Markdown を Slack が解釈する。実機検証（2026-07-28）で、見出しは header、
 * 箇条書きは rich_text_list、`---` は divider、そして **表は table ブロック**へ自動変換されることを確認済み。
 * したがってストリーミング経路では md-to-mrkdwn.mjs の変換（表→等幅コードブロック等）を通さない。
 *
 * @see https://docs.slack.dev/reference/methods/chat.startStream
 */

import { WebClient } from '@slack/web-api';
import { getBotToken, getTeamId } from './slack-notify.mjs';

/**
 * ChatStreamer が markdown_text をメソッド呼び出しにまとめる前にためる文字数。
 * SDK 既定と同じ 256。小さいほど滑らかに流れるが API 呼び出しが増える
 * （chat.appendStream は Tier 4 = 100+/min なので 256 で十分収まる）。
 */
export const STREAM_BUFFER_SIZE = 256;

/** task_update の title は 256 文字上限。 */
const TASK_TITLE_LIMIT = 256;
/** タイトルに畳み込む引数の長さ。1行に収めたいので短めにする。 */
const TOOL_DETAIL_IN_TITLE = 100;
/**
 * ツール一覧（details）に入れる文字数の上限。
 *
 * Slack のドキュメントには task_update chunk の上限を 256 文字とする記述があるが、
 * 実測（2026-07-28）では 5000 文字を投げても通り、100 項目が箇条書きで描画された。
 * カード自体が折りたためるので件数が多くても邪魔にならない。
 * よってここは「暴走したときの安全弁」であって、通常の実行で当たることは想定しない。
 */
const TASK_DETAIL_LIMIT = 3000;
/** ツール一覧の1行あたりの長さ。長い引数で折り返しすぎないように刻む。 */
const TOOL_LOG_LINE_LIMIT = 100;
/** 受付を示す最初のカードの task id。ツールカード（t1, t2, ...）と衝突しない値にする。 */
const OPENING_TASK_ID = 't0';

function truncate(text, limit) {
  const s = String(text ?? '');
  return s.length <= limit ? s : `${s.slice(0, limit - 1)}…`;
}

/**
 * ツールカードのタイトルを組み立てる。`Bash(npm test)` の形で1行に収める。
 * 引数が無いツールはツール名だけ。
 */
function formatToolTitle({ name, detail }) {
  if (!detail) return truncate(name, TASK_TITLE_LIMIT);
  return truncate(`${name}(${truncate(detail, TOOL_DETAIL_IN_TITLE)})`, TASK_TITLE_LIMIT);
}

/**
 * onProgress の入力を chunk 配列へ変換するビルダーを作る。
 *
 * ツールの完了は runSkill から通知されない（呼び出しの発生しか分からない）ため、
 * 「次のツールが来たら前のツールを complete にする」「終了時に残りを complete にする」
 * という近似で status を遷移させる。
 *
 * @returns {{
 *   start: (title: string) => Array<object>,
 *   progress: (p: { text?: string, toolCalls?: string[] }) => Array<object>,
 *   finish: () => Array<object>,
 *   toolCount: () => number,
 *   lastText: () => string,
 * }}
 */
export function createChunkBuilder({ thinkingTitle = '🤖 確認しています...' } = {}) {
  let toolLog = [];
  const textLog = [];
  let lastText = '';
  let currentTitle = null;

  /**
   * 唯一のカード（id は常に OPENING_TASK_ID）を in_progress で更新する。
   * 同じ id に投げるとカードは増えず中身が差し替わるので、これが「いま何をしているか」の
   * 1行インジケータになる。同じ表示への更新はチャンクを出さない（無駄な API 呼び出しを避ける）。
   */
  function showRunning(title) {
    const next = truncate(title, TASK_TITLE_LIMIT);
    if (next === currentTitle) return [];
    currentTitle = next;
    return [{ type: 'task_update', id: OPENING_TASK_ID, title: next, status: 'in_progress' }];
  }

  return {
    /**
     * 受付表示を出す。ここで初めて chat.startStream が走り、Slack にメッセージが現れる。
     */
    start(title) {
      return showRunning(title);
    },

    progress({ text, toolCalls = [], tools } = {}) {
      const chunks = [];

      // tools（{ name, detail } の配列）があればそれを使う。無い呼び出し元のために
      // toolCalls（"Name(detail)" の文字列配列）からも組み立てられるようにしておく。
      const calls = tools?.length
        ? tools
        : toolCalls.map(c => {
          const m = /^([^(]+)\((.*)\)$/s.exec(c);
          return m ? { name: m[1], detail: m[2] } : { name: c, detail: '' };
        });

      for (const call of calls) {
        const title = formatToolTitle(call);
        toolLog.push(title);
        chunks.push(...showRunning(title));
      }

      const trimmed = (text || '').trim();
      if (trimmed) {
        // 同じ本文が再送されたときに二重に流さない（runSkill は assistant メッセージ単位で呼ぶが、
        // 再試行やリプレイで同一テキストが来ても本文が重複しないようにする）。
        if (trimmed !== lastText) {
          chunks.push({ type: 'markdown_text', text: `${lastText ? '\n\n' : ''}${trimmed}` });
          lastText = trimmed;
          // 完了後の組み直し（chat.update）で「どこまでが中間でどれが最終か」を復元するために
          // 流した本文を控えておく。ストリームに流れたものだけが入る。
          textLog.push(trimmed);
        }
        // 本文を出した直後は「何も走っていない」区間になる。表示を考え中に戻して、
        // 実行中インジケータを絶やさない。
        chunks.push(...showRunning(thinkingTitle));
      }

      return chunks;
    },

    /**
     * カードを complete に畳む。ここで初めて呼んだツールの一覧を details に入れる。
     * details を送るのはこの1回だけ（同じ id へ再送すると Slack 側で置換ではなく連結される。
     * 2026-07-28 実機確認）。
     */
    finish() {
      if (currentTitle === null) return [];
      const chunk = {
        type: 'task_update',
        id: OPENING_TASK_ID,
        title: toolLog.length > 0 ? `🔧 ${toolLog.length} tools` : thinkingTitle,
        status: 'complete',
      };
      const details = formatToolLog(toolLog);
      if (details) chunk.details = details;
      currentTitle = null;
      return [chunk];
    },

    toolCount() {
      return toolLog.length;
    },

    lastText() {
      return lastText;
    },

    /** ストリームに流した本文を到着順で返す（最後の1件が最終出力）。 */
    textLog() {
      return [...textLog];
    },

    /**
     * 完了後の chat.update に載せ替えるためのツールカード。
     * ストリーミングが描いた `task_card` と同じ見た目を、こちら側の toolLog から組み直す。
     */
    cardBlock() {
      return buildToolCardBlock({
        toolLog,
        title: toolLog.length > 0 ? `🔧 ${toolLog.length} tools` : thinkingTitle,
      });
    },
  };
}

/**
 * ツールカード（`task_card` ブロック）を組み立てる（pure）。
 *
 * chat.update に渡すときの `details` は文字列では通らず、rich_text オブジェクトが要る
 * （2026-07-29 実機確認: 文字列だと invalid_blocks で `must provide an object`）。
 * ストリーミング中の chunk では文字列で送るので、ここだけ形が違う。
 *
 * @param {Object} params
 * @param {string[]} params.toolLog - ツール呼び出しのタイトル（`Bash(npm test)` 形式）
 * @param {string} params.title - カードの見出し
 * @returns {Object} task_card ブロック
 */
export function buildToolCardBlock({ toolLog = [], title }) {
  const card = {
    type: 'task_card',
    task_id: OPENING_TASK_ID,
    title: truncate(title, TASK_TITLE_LIMIT),
    status: 'complete',
  };
  if (toolLog.length === 0) return card;

  const items = [];
  let used = 0;
  for (const [i, entry] of toolLog.entries()) {
    const text = truncate(entry, TOOL_LOG_LINE_LIMIT);
    if (used + text.length > TASK_DETAIL_LIMIT - 14 && i < toolLog.length - 1) {
      items.push(`…ほか ${toolLog.length - i} 件`);
      break;
    }
    items.push(text);
    used += text.length;
  }

  card.details = {
    type: 'rich_text',
    elements: [{
      type: 'rich_text_list',
      style: 'bullet',
      indent: 0,
      border: 0,
      elements: items.map(text => ({
        type: 'rich_text_section',
        elements: [{ type: 'text', text }],
      })),
    }],
  };
  return card;
}

/**
 * 呼んだツールの一覧を details 用の1つの文字列にまとめる。
 * details の上限（256文字）を超える分は件数だけ添えて落とす。
 */
function formatToolLog(toolLog) {
  if (toolLog.length === 0) return '';
  const lines = [];
  let used = 0;
  for (const [i, entry] of toolLog.entries()) {
    // 行頭に「•」を付ける。長い引数で折り返しても、どこが1件の始まりか分かるようにするため
    // （2026-07-28 スマホ実機で「どこがツールの冒頭か分からん」との指摘）。
    const line = `• ${truncate(entry, TOOL_LOG_LINE_LIMIT)}`;
    const rest = toolLog.length - i;
    // 残りを「…ほか N 件」で締めるぶんの余白を残しつつ詰める
    if (used + line.length + 1 > TASK_DETAIL_LIMIT - 14 && i < toolLog.length - 1) {
      lines.push(`…ほか ${rest} 件`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return truncate(lines.join('\n'), TASK_DETAIL_LIMIT);
}

/**
 * ストリーミング応答を1件ぶん管理するオブジェクトを作る。
 *
 * @param {Object} params
 * @param {string} params.channel
 * @param {string} params.threadTs - chat.startStream は thread_ts 必須
 * @param {string} [params.recipientUserId] - チャンネルへストリームするとき必須（依頼者の User ID）
 * @param {import('../../shared/logger.mjs').Logger} [params.logger]
 * @param {object} [params.client] - テスト用の WebClient 差し替え口
 * @returns {Promise<{
 *   start: (title: string) => Promise<void>,
 *   progress: (p: object) => Promise<void>,
 *   record: (p: object) => void,
 *   stop: (opts?: { markdownText?: string, blocks?: Array }) => Promise<void>,
 *   rebuild: (opts?: { blocks?: Array, text?: string }) => Promise<boolean>,
 *   toolCount: () => number,
 *   textLog: () => string[],
 *   cardBlock: () => object,
 *   messageTs: () => string | undefined,
 * }>}
 */
export async function createStreamReply({ channel, threadTs, recipientUserId, thinkingTitle, logger, client }) {
  const web = client || new WebClient(getBotToken());
  const args = { channel, thread_ts: threadTs };
  // recipient_* はチャンネルへストリームするときに要求される。DM では不要だが、
  // 付けても無害なので取得できたときは常に渡す（分岐を増やさない）。
  if (recipientUserId) {
    args.recipient_user_id = recipientUserId;
    try {
      args.recipient_team_id = await getTeamId();
    } catch (e) {
      logger?.warn?.('Failed to resolve team id for streaming', { error: e.message });
    }
  }

  const streamer = web.chatStream(args, { buffer_size: STREAM_BUFFER_SIZE });
  const builder = createChunkBuilder({ thinkingTitle });

  async function append(chunks) {
    if (!chunks.length) return;
    await streamer.append({ chunks });
  }

  return {
    async start(title) {
      await append(builder.start(title));
    },

    async progress(p) {
      await append(builder.progress(p));
    },

    /**
     * builder（toolLog / textLog）だけを進め、Slack へは何も送らない。
     *
     * 意図: ストリームが失効した後も、完了時の chat.update 組み直し（rebuild）用に
     * 「何が起きたか」の記録は取り続けたい。ここで progress() をそのまま呼ぶと
     * builder は更新されるが、append が毎回 message_not_in_streaming_state で失敗し、
     * 無駄な API 呼び出しと例外処理が発生する。記録だけを分離して呼び分ける。
     */
    record(p) {
      builder.progress(p);
    },

    async stop({ markdownText, blocks } = {}) {
      const closing = builder.finish();
      if (closing.length) {
        await append(closing);
      }
      const stopArgs = {};
      if (markdownText) stopArgs.markdown_text = markdownText;
      if (blocks?.length) stopArgs.blocks = blocks;
      await streamer.stop(stopArgs);
    },

    /**
     * 完了後にメッセージ全体を組み直す（chat.update）。
     *
     * 意図: ストリーミング中は本文の見た目を落とせない（送れる chunk は markdown_text /
     * task_update / plan_update の3種だけで、markdown_text は必ず通常の本文になる）。
     * 流し終えたメッセージは普通のメッセージなので、ここでブロックを差し替えて中間テキストと
     * フッターを小さい灰色（context）にし、overflow を本文右上へ戻す。
     *
     * @returns {Promise<boolean>} 差し替えたら true
     */
    async rebuild({ blocks, text } = {}) {
      const ts = streamer.streamTs;
      if (!ts || !blocks?.length) return false;
      const args = { channel, ts, blocks };
      if (text) args.text = text;
      await web.chat.update(args);
      return true;
    },

    toolCount() {
      return builder.toolCount();
    },

    textLog() {
      return builder.textLog();
    },

    cardBlock() {
      return builder.cardBlock();
    },

    messageTs() {
      return streamer.streamTs;
    },
  };
}
