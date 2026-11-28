import { describe, it, expect } from 'vitest';

import { formatFinalBlocks, formatRebuildBlocks, formatFallbackProgressBlocks, joinIntermediateText, buildResumeCommand } from '../../../lib/bridge/slack/message-formatter.mjs';

/**
 * 完了メッセージの footer は最後の context block に入る。
 * （divider + context の順で末尾に追加されるため、末尾 block の text を見る）
 */
function footerOf(blocks) {
  const last = blocks[blocks.length - 1];
  expect(last.type).toBe('context');
  return last.elements[0].text;
}

describe('formatFinalBlocks footer', () => {
  it('claude（engine 既定）: cost・model・effort を表示する', () => {
    const blocks = formatFinalBlocks({
      messages: ['done'],
      toolCount: 3,
      durationMs: 5000,
      cost: 0.123,
      model: 'opus',
      effort: 'high',
    });
    const footer = footerOf(blocks);
    expect(footer).toContain('🔧 3 tools');
    expect(footer).toContain('API換算$0.123');
    expect(footer).toContain('opus');
    expect(footer).toContain('effort:high');
    expect(footer).not.toContain('codex');
  });

  it('codex: codex・model・effort・limit を表示し、API換算$ は出さない', () => {
    const blocks = formatFinalBlocks({
      messages: ['done'],
      toolCount: 2,
      durationMs: 5000,
      cost: 0.5,
      engine: 'codex',
      model: 'gpt-5-codex',
      effort: 'high',
      rateLimits: { primary: { used_percent: 13, window_minutes: 300 } },
    });
    const footer = footerOf(blocks);
    expect(footer).toContain('🔧 2 tools');
    expect(footer).toContain('codex');
    expect(footer).toContain('model:gpt-5-codex');
    expect(footer).toContain('effort:high');
    expect(footer).toContain('limit 13% / 300m');
    expect(footer).not.toContain('API換算$');
  });

  it('model/effort 無しでも壊れない（claude）', () => {
    const blocks = formatFinalBlocks({
      messages: ['done'],
      toolCount: 1,
      durationMs: 2000,
    });
    const footer = footerOf(blocks);
    expect(footer).toContain('🔧 1 tools');
    expect(footer).toContain('API換算$0.000');
    expect(footer).not.toContain('effort:');
  });

  it('codex で model 無しは default にフォールバックし、rateLimits 無しでも壊れない', () => {
    const blocks = formatFinalBlocks({
      messages: ['done'],
      toolCount: 0,
      durationMs: 1000,
      engine: 'codex',
    });
    const footer = footerOf(blocks);
    expect(footer).toContain('codex');
    expect(footer).toContain('model:default');
    expect(footer).not.toContain('limit ');
    expect(footer).not.toContain('effort:');
  });
});

describe('buildResumeCommand', () => {
  it('claude: tmux new-session 内で cd + claude --resume を起動する', () => {
    expect(buildResumeCommand({ engine: 'claude', cwd: '/repo', sessionId: 'abcdef1234' }))
      .toBe("tmux new-session -As claude-abcdef12 'cd /repo && claude --dangerously-skip-permissions --resume abcdef1234'");
  });

  it('codex: tmux new-session 内で cd + codex resume を起動する', () => {
    expect(buildResumeCommand({ engine: 'codex', cwd: '/repo', sessionId: 'abcdef1234' }))
      .toBe("tmux new-session -As codex-abcdef12 'cd /repo && codex resume abcdef1234'");
  });

  it('cwd 無しなら cd を省略する', () => {
    expect(buildResumeCommand({ engine: 'claude', sessionId: 'abcdef1234' }))
      .toBe("tmux new-session -As claude-abcdef12 'claude --dangerously-skip-permissions --resume abcdef1234'");
  });

  it('sessionId 無しなら空文字を返す', () => {
    expect(buildResumeCommand({ engine: 'claude', cwd: '/repo' })).toBe('');
  });
});

describe('formatFinalBlocks resume オーバーフローメニュー（本文 section の accessory）', () => {
  // resume は本文 section の accessory(overflow … アイコン・右上)に隠し、option.value にコマンドを載せる
  function resumeOverflow(blocks) {
    const sec = blocks.find((b) => b.type === 'section' && b.accessory?.type === 'overflow' && b.accessory?.action_id === 'result_actions');
    return sec?.accessory;
  }

  it('claude: overflow の option.value に engine:sessionId が入る（75文字制限対策）', () => {
    const blocks = formatFinalBlocks({
      messages: ['done'], toolCount: 1, durationMs: 1000,
      sessionId: 'sess-1abc', cwd: '/repo',
    });
    const ov = resumeOverflow(blocks);
    expect(ov).toBeTruthy();
    expect(ov.options).toHaveLength(2);
    expect(ov.options[0].value).toBe('resume:claude:sess-1abc');
    expect(ov.options[0].value.length).toBeLessThanOrEqual(75);
    expect(ov.options[1].text.text).toBe('🔁 Codexに切替');
    expect(ov.options[1].value).toBe('switch_engine');
    // 本文 section の accessory として乗る（独立 actions ブロックは作らない）
    expect(blocks.find((b) => b.type === 'actions')).toBeUndefined();
    // footer(context)は metrics のみ。コマンドは本文に露出しない
    const footerCtx = blocks.find((b) => b.type === 'context' && b.elements?.[0]?.text?.includes('🔧'));
    expect(footerCtx.elements[0].text).not.toContain('tmux');
  });

  it('codex: overflow の option.value に engine:sessionId が入る', () => {
    const blocks = formatFinalBlocks({
      messages: ['done'], toolCount: 1, durationMs: 1000,
      engine: 'codex', sessionId: 'sess-2abc', cwd: '/repo',
    });
    const ov = resumeOverflow(blocks);
    expect(ov.options[0].value).toBe('resume:codex:sess-2abc');
    expect(ov.options[1].text.text).toBe('🔁 Claudeに切替');
  });

  it('sessionId 無しなら overflow accessory を付けない', () => {
    const blocks = formatFinalBlocks({
      messages: ['done'], toolCount: 1, durationMs: 1000,
    });
    expect(blocks.find((b) => b.accessory)).toBeUndefined();
    const footer = footerOf(blocks);
    expect(footer).toContain('🔧 1 tools');
  });
});

describe('formatFinalBlocks の表（chat.update 経路）', () => {
  const TABLE_MD = [
    '| 項目 | 現行 |',
    '|---|---|',
    '| 進捗 | chat.update |',
  ].join('\n');

  it('本文中の表を table ブロックに切り出す', () => {
    const blocks = formatFinalBlocks({
      messages: [`まとめます。\n\n${TABLE_MD}\n\n以上です。`],
      toolCount: 1, durationMs: 1000, cost: 0,
    });
    expect(blocks.map(b => b.type)).toEqual(['section', 'table', 'section', 'divider', 'context']);
  });

  it('overflow は table ではなく section の accessory に付ける', () => {
    const blocks = formatFinalBlocks({
      messages: [`${TABLE_MD}\n\nあとがき。`],
      toolCount: 1, durationMs: 1000, cost: 0, sessionId: 'sess-1',
    });
    const withAccessory = blocks.find(b => b.accessory);
    expect(withAccessory.type).toBe('section');
    expect(blocks.find(b => b.type === 'table')).not.toHaveProperty('accessory');
  });

  it('表が無ければ従来どおり section のみ', () => {
    const blocks = formatFinalBlocks({
      messages: ['ふつうの本文。'], toolCount: 0, durationMs: 1000, cost: 0,
    });
    expect(blocks.map(b => b.type)).toEqual(['section', 'divider', 'context']);
  });

  it('上限を超える表は table にせずコードブロックへ畳む（従来の見た目）', () => {
    // 21列（上限20超え）× ヘッダ+データ の2行。convertTables は複数行のときコードブロックで囲む
    const row = (p) => `|${Array.from({ length: 21 }, (_, i) => ` ${p}${i} `).join('|')}|`;
    const blocks = formatFinalBlocks({
      messages: [`まえ\n${row('h')}\n${row('v')}\nあと`], toolCount: 0, durationMs: 1000, cost: 0,
    });
    expect(blocks.some(b => b.type === 'table')).toBe(false);
    expect(blocks.find(b => b.type === 'section').text.text).toContain('```');
  });
});

describe('formatFinalBlocks の overflow 置き場', () => {
  const ONLY_TABLE = '| a | b |\n|---|---|\n| 1 | 2 |';

  it('本文が表だけでも overflow を落とさず、フッターの section で受け止める', () => {
    const blocks = formatFinalBlocks({
      messages: [ONLY_TABLE], toolCount: 1, durationMs: 1000, cost: 0, sessionId: 'sess-1',
    });
    expect(blocks.map(b => b.type)).toEqual(['table', 'divider', 'section']);
    const withAccessory = blocks.find(b => b.accessory);
    expect(withAccessory.type).toBe('section');
    expect(withAccessory.text.text).toContain('1 tools');
  });

  it('sessionId が無ければフッターは従来どおり context（小さい灰色）', () => {
    const blocks = formatFinalBlocks({
      messages: [ONLY_TABLE], toolCount: 1, durationMs: 1000, cost: 0,
    });
    expect(blocks.map(b => b.type)).toEqual(['table', 'divider', 'context']);
  });

  it('本文に section があればフッターは context のまま', () => {
    const blocks = formatFinalBlocks({
      messages: [`まえおき。\n\n${ONLY_TABLE}`], toolCount: 1, durationMs: 1000, cost: 0, sessionId: 'sess-1',
    });
    expect(blocks.at(-1).type).toBe('context');
    expect(blocks.find(b => b.accessory).type).toBe('section');
  });
});

/**
 * ストリーミング完了後の組み直し（chat.update）。
 * 中間テキストとフッターを context（小さい灰色）へ落とし、overflow を本文右上へ戻す。
 */
describe('formatRebuildBlocks', () => {
  const CARD = { type: 'task_card', task_id: 't0', title: '🔧 2 tools', status: 'complete' };

  it('カード → 中間 context → 本文 section → divider → フッター context の順に並ぶ', () => {
    const blocks = formatRebuildBlocks({
      card: CARD,
      texts: ['調べています', '引き続き調べています', '完了しました'],
      toolCount: 2, durationMs: 162000, cost: 2.071, model: 'sonnet', effort: 'xhigh',
      sessionId: 'sess-1',
    });

    expect(blocks.map(b => b.type)).toEqual(['task_card', 'context', 'section', 'divider', 'context']);
    expect(blocks[1].elements[0].text).toContain('調べています');
    expect(blocks[1].elements[0].text).toContain('引き続き調べています');
    expect(blocks[1].elements[0].text).not.toContain('完了しました'); // 最後は本文側
    expect(blocks[2].text.text).toContain('完了しました');
    expect(blocks[2].accessory.type).toBe('overflow');
  });

  it('カードがあるときフッターにツール数を重ねない', () => {
    const withCard = formatRebuildBlocks({ card: CARD, texts: ['done'], toolCount: 2, durationMs: 1000, cost: 0 });
    expect(footerOf(withCard)).not.toContain('tools');

    const withoutCard = formatRebuildBlocks({ texts: ['done'], toolCount: 2, durationMs: 1000, cost: 0 });
    expect(footerOf(withoutCard)).toContain('🔧 2 tools');
  });

  it('本文が1件だけなら中間 context を出さない', () => {
    const blocks = formatRebuildBlocks({ card: CARD, texts: ['完了しました'], toolCount: 0, durationMs: 1000, cost: 0 });
    expect(blocks.map(b => b.type)).toEqual(['task_card', 'section', 'divider', 'context']);
  });

  it('本文が1度も流れなければ resultText を本文にする', () => {
    const blocks = formatRebuildBlocks({ texts: [], resultText: 'ツールだけで終わりました', toolCount: 1, durationMs: 1000, cost: 0 });
    expect(blocks.find(b => b.type === 'section').text.text).toContain('ツールだけで終わりました');
  });

  it('エラーは本文の末尾に足す', () => {
    const blocks = formatRebuildBlocks({
      texts: ['やってみたます'], toolCount: 0, durationMs: 1000, cost: 0,
      isError: true, errorDetail: 'timeout',
    });
    expect(blocks.find(b => b.type === 'section').text.text).toContain('❌ timeout');
  });

  it('本文が表だけのときは overflow をフッターの section で受け止める', () => {
    const blocks = formatRebuildBlocks({
      card: CARD, texts: ['| a | b |\n|---|---|\n| 1 | 2 |'],
      toolCount: 1, durationMs: 1000, cost: 0, sessionId: 'sess-1',
    });
    expect(blocks.map(b => b.type)).toEqual(['task_card', 'table', 'divider', 'section']);
    expect(blocks.at(-1).accessory.type).toBe('overflow');
  });
});

/**
 * ストリーム失効後の chat.update フォールバック表示。formatRebuildBlocks と同じ並びにして、
 * 失効の前後で見た目が変わらないようにする（フッターだけ「考え中」テキスト）。
 */
describe('formatFallbackProgressBlocks', () => {
  const CARD = { type: 'task_card', task_id: 't0', title: '🔧 2 tools', status: 'complete' };

  it('カード → 中間 context → 本文 section → divider → フッター context の順に並ぶ', () => {
    const blocks = formatFallbackProgressBlocks({
      card: CARD,
      texts: ['調べています', '引き続き調べています', '完了しました'],
      thinkingText: '🤖 確認しています...',
    });

    expect(blocks.map(b => b.type)).toEqual(['task_card', 'context', 'section', 'divider', 'context']);
    expect(blocks[1].elements[0].text).toContain('調べています');
    expect(blocks[1].elements[0].text).toContain('引き続き調べています');
    expect(blocks[1].elements[0].text).not.toContain('完了しました'); // 最後は本文側
    expect(blocks[2].text.text).toContain('完了しました');
    expect(blocks.at(-1).elements[0].text).toBe('🤖 確認しています...');
  });

  it('sessionId は渡さないので resume の overflow メニューを出さない', () => {
    const blocks = formatFallbackProgressBlocks({
      card: CARD, texts: ['完了しました'], thinkingText: '🤖 確認しています',
    });
    expect(blocks.find(b => b.accessory)).toBeUndefined();
  });

  it('texts が1件だけなら中間 context を出さない', () => {
    const blocks = formatFallbackProgressBlocks({
      card: CARD, texts: ['完了しました'], thinkingText: '🤖 確認しています',
    });
    expect(blocks.map(b => b.type)).toEqual(['task_card', 'section', 'divider', 'context']);
  });

  it('texts が空なら本文 section を作らない（空 text の section は Slack が invalid_blocks で弾く）', () => {
    // 2026-08-21: ストリーム失効直後・本文0件の状態で chat.update が invalid_blocks
    // （/blocks/1/text/text must be more than 0 characters）で失敗し続け、
    // 進捗カードが error 表示のまま固まった回帰の再現ケース。
    const blocks = formatFallbackProgressBlocks({
      card: CARD, texts: [], thinkingText: '🤖 確認しています',
    });
    expect(blocks.map(b => b.type)).toEqual(['task_card', 'divider', 'context']);
    expect(blocks.filter(b => b.type === 'section' && !b.text?.text)).toEqual([]);
  });
});

describe('joinIntermediateText', () => {
  it('上限を超えたら古い方から落として省略を添える', () => {
    const text = joinIntermediateText(['ふるい', 'x'.repeat(50), 'あたらしい'], 60);
    expect(text).toContain('あたらしい');
    expect(text).not.toContain('ふるい');
    expect(text).toContain('…（前の経過は省略）');
  });

  it('Markdown は mrkdwn へ変換する（**太字** → *太字*）', () => {
    expect(joinIntermediateText(['**だいじ**なこと'])).toBe('*だいじ*なこと');
  });

  it('空文字は落とす', () => {
    expect(joinIntermediateText(['', '  ', 'のこる'])).toBe('のこる');
  });
});
