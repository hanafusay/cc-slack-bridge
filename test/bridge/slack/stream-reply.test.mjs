/**
 * test/bridge/slack/stream-reply.test.mjs — onProgress → chunk 変換と ChatStreamer への受け渡し
 *
 * Slack API は呼ばない。createChunkBuilder は純粋関数なのでそのまま、
 * createStreamReply は client を注入して WebClient を差し替える。
 *
 * 表示方針: カードは1枚だけ（id 固定）を使い回し、「いま何をしているか」を title で差し替える。
 * 完了時に `🔧 N tools` へ畳み、呼んだツールの一覧を details に入れる。
 * 意図: スマホで縦の場所を取らないこと（2026-07-28 実機比較・担当者判断）。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockGetTeamId = vi.fn().mockResolvedValue('T0TEAM');
vi.mock('../../../lib/bridge/slack/slack-notify.mjs', () => ({
  getBotToken: () => 'xoxb-test',
  getTeamId: () => mockGetTeamId(),
}));

const { createChunkBuilder, createStreamReply, STREAM_BUFFER_SIZE } = await import('../../../lib/bridge/slack/stream-reply.mjs');

const CARD = 't0';

beforeEach(() => {
  vi.clearAllMocks();
  mockGetTeamId.mockResolvedValue('T0TEAM');
});

describe('createChunkBuilder', () => {
  it('start() は受付表示のカードを in_progress で出す', () => {
    const b = createChunkBuilder();
    expect(b.start('🤖 確認しています...')).toEqual([
      { type: 'task_update', id: CARD, title: '🤖 確認しています...', status: 'in_progress' },
    ]);
  });

  it('ツールごとにカードを増やさず、同じ id の title を差し替える', () => {
    const b = createChunkBuilder();
    b.start('🤖 確認しています');
    expect(b.progress({ tools: [{ name: 'Bash', detail: 'npm test' }] })).toEqual([
      { type: 'task_update', id: CARD, title: 'Bash(npm test)', status: 'in_progress' },
    ]);
    expect(b.progress({ tools: [{ name: 'Read', detail: '/a.mjs' }] })).toEqual([
      { type: 'task_update', id: CARD, title: 'Read(/a.mjs)', status: 'in_progress' },
    ]);
    expect(b.toolCount()).toBe(2);
  });

  it('引数の無いツールはツール名だけを出す', () => {
    const b = createChunkBuilder();
    expect(b.progress({ tools: [{ name: 'Weird', detail: '' }] })).toEqual([
      { type: 'task_update', id: CARD, title: 'Weird', status: 'in_progress' },
    ]);
  });

  it('tools が無ければ toolCalls の "Name(detail)" をそのまま使う', () => {
    const b = createChunkBuilder();
    expect(b.progress({ toolCalls: ['Read(/a.mjs)'] })).toEqual([
      { type: 'task_update', id: CARD, title: 'Read(/a.mjs)', status: 'in_progress' },
    ]);
  });

  it('同じ表示への更新はチャンクを出さない（無駄な API 呼び出しを避ける）', () => {
    const b = createChunkBuilder();
    b.progress({ tools: [{ name: 'Bash', detail: 'npm test' }] });
    expect(b.progress({ tools: [{ name: 'Bash', detail: 'npm test' }] })).toEqual([]);
    // 呼ばれた回数自体は数える
    expect(b.toolCount()).toBe(2);
  });

  it('本文を流したあとは考え中に戻す（実行中が0枚の区間を作らない）', () => {
    const b = createChunkBuilder();
    b.start('🤖 確認しています');
    expect(b.progress({ text: '完了しました' })).toEqual([
      { type: 'markdown_text', text: '完了しました' },
      { type: 'task_update', id: CARD, title: '🤖 確認しています...', status: 'in_progress' },
    ]);
  });

  it('2件目以降の本文は空行で区切って追記する', () => {
    const b = createChunkBuilder();
    b.progress({ text: 'いちばんめ' });
    const chunks = b.progress({ text: 'にばんめ' });
    expect(chunks.find(c => c.type === 'markdown_text')).toEqual({ type: 'markdown_text', text: '\n\nにばんめ' });
  });

  it('同じ本文が再送されても二重に流さない', () => {
    const b = createChunkBuilder();
    b.progress({ text: 'おなじ' });
    expect(b.progress({ text: 'おなじ' }).some(c => c.type === 'markdown_text')).toBe(false);
    expect(b.lastText()).toBe('おなじ');
  });

  it('空文字・空白だけの本文は流さない', () => {
    const b = createChunkBuilder();
    expect(b.progress({ text: '   ' })).toEqual([]);
    expect(b.progress({})).toEqual([]);
  });

  it('finish() は `🔧 N tools` へ畳み、一覧を details に入れる', () => {
    const b = createChunkBuilder();
    b.start('🤖 確認しています');
    b.progress({ tools: [{ name: 'Bash', detail: 'npm test' }] });
    b.progress({ tools: [{ name: 'Read', detail: '/a.mjs' }] });
    expect(b.finish()).toEqual([{
      type: 'task_update',
      id: CARD,
      title: '🔧 2 tools',
      status: 'complete',
      details: '• Bash(npm test)\n• Read(/a.mjs)',
    }]);
  });

  it('ツールを1つも呼ばなければ details を付けない', () => {
    const b = createChunkBuilder();
    b.start('🤖 確認しています');
    const [chunk] = b.finish();
    expect(chunk.status).toBe('complete');
    expect(chunk).not.toHaveProperty('details');
  });

  it('start していなければ finish は何も出さない', () => {
    expect(createChunkBuilder().finish()).toEqual([]);
  });

  it('finish は1回だけ（2回目は空）', () => {
    const b = createChunkBuilder();
    b.start('🤖 確認しています');
    expect(b.finish()).toHaveLength(1);
    expect(b.finish()).toEqual([]);
  });

  it('ツールが多くても一覧は省略しない（カード自体が折りたためるため）', () => {
    const b = createChunkBuilder();
    b.start('🤖 確認しています');
    for (let i = 0; i < 20; i++) {
      b.progress({ tools: [{ name: 'Bash', detail: `command number ${i}` }] });
    }
    const [chunk] = b.finish();
    expect(chunk.title).toBe('🔧 20 tools');
    expect(chunk.details.split('\n')).toHaveLength(20);
    expect(chunk.details).not.toContain('…ほか');
  });

  it('暴走時の安全弁として上限を超えたぶんは件数で締める', () => {
    const b = createChunkBuilder();
    b.start('🤖 確認しています');
    for (let i = 0; i < 200; i++) {
      b.progress({ tools: [{ name: 'Bash', detail: `command ${i} ${'x'.repeat(60)}` }] });
    }
    const [chunk] = b.finish();
    expect(chunk.details.length).toBeLessThanOrEqual(3000);
    expect(chunk.details).toContain('…ほか');
  });

  it('タイトルの引数は 100 文字で丸める', () => {
    const b = createChunkBuilder();
    const [chunk] = b.progress({ tools: [{ name: 'Grep', detail: 'x'.repeat(400) }] });
    expect(chunk.title.startsWith('Grep(')).toBe(true);
    expect(chunk.title.length).toBeLessThanOrEqual(107); // "Grep(" + 100 + ")"
  });
});

describe('完了後の組み直し用の素材', () => {
  it('textLog() は流した本文を到着順で返す（重複は流さないので入らない）', () => {
    const b = createChunkBuilder();
    b.progress({ text: '中間結果です' });
    b.progress({ text: '中間結果です' });
    b.progress({ text: '完了しました' });
    expect(b.textLog()).toEqual(['中間結果です', '完了しました']);
  });

  it('cardBlock() は details を rich_text で組む（chat.update は文字列を受け付けない）', () => {
    const b = createChunkBuilder();
    b.progress({ tools: [{ name: 'Bash', detail: 'ls' }] });
    b.progress({ tools: [{ name: 'Read', detail: '/a.mjs' }] });

    const card = b.cardBlock();
    expect(card.type).toBe('task_card');
    expect(card.task_id).toBe(CARD);
    expect(card.title).toBe('🔧 2 tools');
    expect(card.status).toBe('complete');
    expect(card.details.type).toBe('rich_text');
    const items = card.details.elements[0].elements.map(e => e.elements[0].text);
    expect(items).toEqual(['Bash(ls)', 'Read(/a.mjs)']);
  });

  it('ツールを1つも呼んでいなければ details を付けない', () => {
    const card = createChunkBuilder().cardBlock();
    expect(card.details).toBeUndefined();
    expect(card.title).toBe('🤖 確認しています...');
  });
});

describe('createStreamReply', () => {
  function fakeClient() {
    const streamer = {
      append: vi.fn().mockResolvedValue({}),
      stop: vi.fn().mockResolvedValue({}),
      streamTs: '999.111',
    };
    const client = {
      chatStream: vi.fn().mockReturnValue(streamer),
      chat: { update: vi.fn().mockResolvedValue({ ok: true }) },
    };
    return { client, streamer };
  }

  it('channel / thread_ts / recipient_* と buffer_size を渡す', async () => {
    const { client, streamer } = fakeClient();
    await createStreamReply({ channel: 'C1', threadTs: '111.222', recipientUserId: 'U9', client });
    expect(client.chatStream).toHaveBeenCalledWith(
      { channel: 'C1', thread_ts: '111.222', recipient_user_id: 'U9', recipient_team_id: 'T0TEAM' },
      { buffer_size: STREAM_BUFFER_SIZE },
    );
    expect(streamer.append).not.toHaveBeenCalled();
  });

  it('recipientUserId が無ければ recipient_* を付けない（team id も引かない）', async () => {
    const { client } = fakeClient();
    await createStreamReply({ channel: 'C1', threadTs: '111.222', client });
    expect(client.chatStream).toHaveBeenCalledWith(
      { channel: 'C1', thread_ts: '111.222' },
      { buffer_size: STREAM_BUFFER_SIZE },
    );
    expect(mockGetTeamId).not.toHaveBeenCalled();
  });

  it('team id の取得に失敗しても recipient_user_id だけで続行する', async () => {
    const { client } = fakeClient();
    mockGetTeamId.mockRejectedValue(new Error('missing_scope'));
    const warn = vi.fn();
    await createStreamReply({ channel: 'C1', threadTs: '1.2', recipientUserId: 'U9', client, logger: { warn } });
    expect(client.chatStream).toHaveBeenCalledWith(
      { channel: 'C1', thread_ts: '1.2', recipient_user_id: 'U9' },
      { buffer_size: STREAM_BUFFER_SIZE },
    );
    expect(warn).toHaveBeenCalled();
  });

  it('start → progress → stop でカード1枚を使い回し、最後に blocks を渡す', async () => {
    const { client, streamer } = fakeClient();
    const s = await createStreamReply({
      channel: 'C1',
      threadTs: '1.2',
      thinkingTitle: '💅 ギャルが考え中〜',
      client,
    });

    await s.start('🤖 確認しています');
    await s.progress({ tools: [{ name: 'Read', detail: '/a' }] });
    await s.progress({ text: '完了しました' });
    await s.stop({ blocks: [{ type: 'divider' }] });

    expect(streamer.append.mock.calls.map(c => c[0].chunks)).toEqual([
      [{ type: 'task_update', id: CARD, title: '🤖 確認しています', status: 'in_progress' }],
      [{ type: 'task_update', id: CARD, title: 'Read(/a)', status: 'in_progress' }],
      [
        { type: 'markdown_text', text: '完了しました' },
        { type: 'task_update', id: CARD, title: '💅 ギャルが考え中〜', status: 'in_progress' },
      ],
      [{ type: 'task_update', id: CARD, title: '🔧 1 tools', status: 'complete', details: '• Read(/a)' }],
    ]);
    expect(streamer.stop).toHaveBeenCalledWith({ blocks: [{ type: 'divider' }] });
    expect(s.toolCount()).toBe(1);
  });

  it('stop は畳みの chunk を append してから止める', async () => {
    const { client, streamer } = fakeClient();
    const s = await createStreamReply({ channel: 'C1', threadTs: '1.2', client });
    await s.start('🤖 確認しています');
    await s.progress({ tools: [{ name: 'Bash', detail: 'ls' }] });
    await s.stop({ markdownText: 'おわり' });

    expect(streamer.append.mock.calls.at(-1)[0].chunks).toEqual([
      { type: 'task_update', id: CARD, title: '🔧 1 tools', status: 'complete', details: '• Bash(ls)' },
    ]);
    expect(streamer.stop).toHaveBeenCalledWith({ markdown_text: 'おわり' });
  });

  it('渡すものが無ければ append を呼ばない', async () => {
    const { client, streamer } = fakeClient();
    const s = await createStreamReply({ channel: 'C1', threadTs: '1.2', client });
    await s.progress({ text: '  ' });
    expect(streamer.append).not.toHaveBeenCalled();
  });

  it('rebuild は流したメッセージの ts を宛先に chat.update する', async () => {
    const { client } = fakeClient();
    const s = await createStreamReply({ channel: 'C1', threadTs: '1.2', client });
    await s.start('🤖 確認しています');
    await s.progress({ text: '完了しました' });
    await s.stop({});

    const blocks = [{ type: 'context', elements: [] }];
    expect(await s.rebuild({ blocks, text: '完了しました' })).toBe(true);
    expect(client.chat.update).toHaveBeenCalledWith({
      channel: 'C1', ts: '999.111', blocks, text: '完了しました',
    });
  });

  it('messageTs は進捗ストリームのメッセージIDを返す', async () => {
    const { client } = fakeClient();
    const s = await createStreamReply({ channel: 'C1', threadTs: '1.2', client });

    expect(s.messageTs()).toBe('999.111');
  });

  it('ストリームが始まっていない・blocks が空なら組み直さない', async () => {
    const { client, streamer } = fakeClient();
    streamer.streamTs = undefined;
    const s = await createStreamReply({ channel: 'C1', threadTs: '1.2', client });
    expect(await s.rebuild({ blocks: [{ type: 'divider' }] })).toBe(false);

    streamer.streamTs = '999.111';
    expect(await s.rebuild({ blocks: [] })).toBe(false);
    expect(client.chat.update).not.toHaveBeenCalled();
  });
});
