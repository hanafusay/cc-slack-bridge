/**
 * test/bridge/approval/approval.test.mjs — approval アクションハンドラのキャラクタリゼーションテスト
 *
 * リファクタリング前の振る舞いを記録する characterization test。
 * 外部依存はすべて vi.mock() でモック。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// --- モック宣言（vi.mock は巻き上げられるため import より前に置く必要がある） ---

vi.mock('../../../lib/bridge/slack/slack-notify.mjs', () => ({
  updateMessage: vi.fn(),
  addReaction: vi.fn(),
  postBlockKit: vi.fn(),
  joinPublicChannel: vi.fn(),
  postMessage: vi.fn(),
}));

vi.mock('../../../lib/bridge/approval/approval-store.mjs', () => ({
  getPendingApproval: vi.fn(),
  deletePendingApproval: vi.fn(),
  updateApprovalState: vi.fn(),
}));

vi.mock('../../../lib/bridge/conversation/message-parser.mjs', () => ({
  extractAttachments: vi.fn(() => ''),
  resolveSlackUrls: vi.fn(async () => ''),
}));

vi.mock('../../../lib/bridge/conversation/file-extractor.mjs', () => ({
  extractFiles: vi.fn(async () => ''),
}));

vi.mock('../../../lib/bridge/conversation/prompt-builder.mjs', () => ({
  buildFullPrompt: vi.fn(async () => 'test prompt'),
}));

vi.mock('../../../lib/bridge/conversation/executor.mjs', () => ({
  executeInThread: vi.fn(async () => ({
    result: { result: 'test reply', numTurns: 3 },
    durationMs: 5000,
    cost: 0.05,
  })),
}));

vi.mock('../../../lib/bridge/slack/message-formatter.mjs', () => ({
  formatFinalBlocks: vi.fn(() => [{ type: 'section', text: { type: 'mrkdwn', text: 'test' } }]),
}));

vi.mock('../../../lib/bridge/slack/block-kit.mjs', () => ({
  replaceActionsWithText: vi.fn(() => [{ type: 'section', text: { type: 'mrkdwn', text: 'updated' } }]),
  buildConfirmBlocks: vi.fn(() => []),
}));

vi.mock('../../../lib/config/config.mjs', () => ({
  AUTHORIZED_USER: 'UOWNER',
  defaults: { botProfile: 'assistant' },
}));

const mockLoadBotProfile = vi.fn();
const mockRestoreBotProfileSnapshot = vi.fn();
vi.mock('../../../lib/config/bot-profile.mjs', () => ({
  loadBotProfile: (...args) => mockLoadBotProfile(...args),
  restoreBotProfileSnapshot: (...args) => mockRestoreBotProfileSnapshot(...args),
}));

// --- vi.mock() の後で動的 import してモック関数の参照を取得 ---

const slackNotify = await import('../../../lib/bridge/slack/slack-notify.mjs');
const approvalStore = await import('../../../lib/bridge/approval/approval-store.mjs');
const executor = await import('../../../lib/bridge/conversation/executor.mjs');
const promptBuilder = await import('../../../lib/bridge/conversation/prompt-builder.mjs');
const blockKit = await import('../../../lib/bridge/slack/block-kit.mjs');
const { registerApprovalActions } = await import('../../../lib/bridge/approval/approval-actions.mjs');

// --- テストユーティリティ ---

/**
 * アクションハンドラを登録・呼び出しできる Fake App
 */
function createFakeApp() {
  const handlers = {};
  return {
    action: (name, fn) => { handlers[name] = fn; },
    trigger: (name, body) => handlers[name]({ ack: vi.fn(), body }),
    handlers,
  };
}

/**
 * body テンプレート
 */
function makeBody(actionId, approvalId, userId = 'UOWNER') {
  return {
    user: { id: userId },
    channel: { id: 'CAPPROVAL' },
    message: { ts: 'MSG_TS', blocks: [{ type: 'actions', elements: [] }] },
    actions: [{ action_id: actionId, value: approvalId }],
  };
}

/**
 * ベースとなる pending データ
 */
const basePending = {
  originalChannel: 'C_GENERAL',
  originalThreadTs: '99.001',
  originalUser: 'UOTHER',
  originalUserName: 'OtherUser',
  originalMessage: { ts: '99.001', attachments: [], files: [] },
  mentionContent: '質問です',
  botProfileSnapshot: { snapshotVersion: 1, profile: { id: 'gal' }, personaText: 'ギャル人格' },
  executionSnapshot: {
    workspaceId: 'workspace-a',
    cwd: '/Users/example/workspaces/workspace-a',
    enginePolicy: { engine: 'codex', codexModel: 'gpt-5.4', streaming: true },
  },
};

const galApproval = {
  approveButton: '✅ ギャルが返信するね', instructionButton: '📝 指示ちょうだい', rejectButton: '❌ 今回は見送るね',
  runningText: '⏳ ギャルが返信を準備中...', replyUnavailableText: 'ギャル、返信を作れなかった。もう一度お願い！ ✨',
  completedText: '✅ ギャルが返信したよ！', rejectedText: '❌ 今回は見送ったよ',
  instructionStateText: '📝 どう返信するか教えてね', instructionPromptText: 'どんな返信にする？✨',
  sentText: '✅ 送ったよ！', instructionCompletedText: '✅ ギャルが返信したよ！（指示つき）',
  redoText: '✏️ もう一度つくるね...', redoPromptText: 'もう一度、返信の指示を教えてね！✨',
  cancelText: '❌ やめたよ', draftTitle: '📝 *ギャルの返信（下書き）*', instructionFailedText: 'ギャル、うまく作れなかった。もう一度教えてね ✨',
  sendButton: '✅ 送るね', redoButton: '✏️ 作り直すね', cancelButton: '❌ やめるね',
  mentionSuffix: 'メンションしてくれたよ！',
  channelJoinFailureText: '⚠️ ギャル、このチャンネルには参加できなかったよ。',
};

const galSnapshot = { profile: { id: 'gal', displayName: 'ギャル', notificationEmoji: '✨', approval: galApproval }, personaText: 'ギャル人格' };

// --- テスト本体 ---

describe('registerApprovalActions', () => {
  let app;

  beforeEach(() => {
    vi.clearAllMocks();
    app = createFakeApp();
    registerApprovalActions(app, {
      buildMessageContent: vi.fn(async () => 'test content'),
      buildFullPrompt: promptBuilder.buildFullPrompt,
      executeInThread: executor.executeInThread,
    });

    // デフォルト: getPendingApproval は basePending を返す
    approvalStore.getPendingApproval.mockReturnValue({ ...basePending });

    // デフォルト: postBlockKit は成功する
    slackNotify.postBlockKit.mockResolvedValue({});
    slackNotify.updateMessage.mockResolvedValue({});
    slackNotify.joinPublicChannel.mockResolvedValue({});
    slackNotify.postMessage.mockResolvedValue({});
    mockLoadBotProfile.mockReturnValue({
      profile: { id: 'gal', displayName: 'ギャル' },
      personaPath: '/profiles/gal/persona.md',
    });
    mockRestoreBotProfileSnapshot.mockReturnValue(galSnapshot);
  });

  // =========================================================================
  // assistant_approve
  // =========================================================================

  describe('assistant_approve', () => {
    it('1. 未認可ユーザー → executeInThread が呼ばれない', async () => {
      const body = makeBody('assistant_approve', 'APPROVAL_1', 'UOTHER');
      await app.trigger('assistant_approve', body);

      expect(executor.executeInThread).not.toHaveBeenCalled();
    });

    it('2. 期限切れ (getPendingApproval が null) → ⏰ 期限切れメッセージで updateMessage', async () => {
      approvalStore.getPendingApproval.mockReturnValue(null);

      const body = makeBody('assistant_approve', 'APPROVAL_1');
      await app.trigger('assistant_approve', body);

      expect(slackNotify.updateMessage).toHaveBeenCalledWith(
        'CAPPROVAL',
        'MSG_TS',
        '⏰ この承認リクエストは期限切れです。'
      );
      expect(executor.executeInThread).not.toHaveBeenCalled();
    });

    it('3. ハッピーパス → executeInThread 呼び出し・originalChannel に postBlockKit・completed 状態に更新', async () => {
      const body = makeBody('assistant_approve', 'APPROVAL_1');
      await app.trigger('assistant_approve', body);

      // executeInThread が呼ばれること
      expect(executor.executeInThread).toHaveBeenCalledOnce();

      // 元チャンネルに postBlockKit で投稿すること
      expect(slackNotify.postBlockKit).toHaveBeenCalledWith(
        'C_GENERAL',
        expect.any(Array),
        expect.any(String),
        { thread_ts: '99.001' }
      );

      // completed 状態に更新すること
      expect(approvalStore.updateApprovalState).toHaveBeenCalledWith('APPROVAL_1', 'completed');
    });

    it('承認待ちの間に現在のprofile選択が変わっても、保存済みsnapshotをpromptと実行に渡す', async () => {
      mockLoadBotProfile.mockReturnValue({ profile: { id: 'assistant', displayName: 'アシスタント' } });

      await app.trigger('assistant_approve', makeBody('assistant_approve', 'APPROVAL_1'));

      expect(mockRestoreBotProfileSnapshot).toHaveBeenCalledWith(basePending.botProfileSnapshot);
      expect(mockLoadBotProfile).not.toHaveBeenCalled();
      expect(promptBuilder.buildFullPrompt).toHaveBeenCalledWith(expect.objectContaining({ botProfile: galSnapshot }));
      expect(executor.executeInThread).toHaveBeenCalledWith(expect.objectContaining({ botProfile: galSnapshot }));
    });

    it('承認待ちの間に設定が変わっても、受付時のworkspaceとengine snapshotで実行する', async () => {
      await app.trigger('assistant_approve', makeBody('assistant_approve', 'APPROVAL_1'));

      expect(executor.executeInThread).toHaveBeenCalledWith(expect.objectContaining({
        workspaceId: 'workspace-a',
        cwd: '/Users/example/workspaces/workspace-a',
        enginePolicy: basePending.executionSnapshot.enginePolicy,
      }));
    });

    it('4. not_in_channel エラー → joinPublicChannel を呼び出してリトライ・completed に更新', async () => {
      const notInChannelError = new Error('not_in_channel');
      notInChannelError.code = 'not_in_channel';

      // 1回目は not_in_channel エラー、2回目は成功
      slackNotify.postBlockKit
        .mockRejectedValueOnce(notInChannelError)
        .mockResolvedValue({});

      const body = makeBody('assistant_approve', 'APPROVAL_1');
      await app.trigger('assistant_approve', body);

      // joinPublicChannel が呼ばれること
      expect(slackNotify.joinPublicChannel).toHaveBeenCalledWith('C_GENERAL');

      // postBlockKit が2回呼ばれること（最初の失敗 + リトライ）
      expect(slackNotify.postBlockKit).toHaveBeenCalledTimes(2);

      // リトライ後に completed に更新すること
      expect(approvalStore.updateApprovalState).toHaveBeenCalledWith('APPROVAL_1', 'completed');
    });
  });

  it('galの承認操作は全て保存済みprofileの文言を使い、アシスタント表記を出さない', async () => {
    const visible = [];
    blockKit.replaceActionsWithText.mockImplementation((_blocks, text) => {
      visible.push(text);
      return [];
    });
    slackNotify.postMessage.mockImplementation(async (_channel, text) => { visible.push(text); });
    slackNotify.updateMessage.mockImplementation(async (_channel, _ts, text) => { if (text) visible.push(text); });

    await app.trigger('assistant_approve', makeBody('assistant_approve', 'APPROVAL_1'));
    await app.trigger('assistant_instruct', makeBody('assistant_instruct', 'APPROVAL_1'));
    approvalStore.getPendingApproval.mockReturnValue({ ...basePending, draftReply: '下書き', notifyTs: 'NOTIFY_TS' });
    await app.trigger('assistant_send', makeBody('assistant_send', 'APPROVAL_1'));
    await app.trigger('assistant_redo', makeBody('assistant_redo', 'APPROVAL_1'));
    await app.trigger('assistant_cancel', makeBody('assistant_cancel', 'APPROVAL_1'));
    await app.trigger('assistant_reject', makeBody('assistant_reject', 'APPROVAL_1'));

    expect(visible).toEqual(expect.arrayContaining([
      galApproval.runningText, galApproval.completedText, galApproval.instructionStateText,
      galApproval.instructionPromptText, galApproval.sentText, galApproval.instructionCompletedText,
      galApproval.redoText, galApproval.redoPromptText, galApproval.cancelText, galApproval.rejectedText,
    ]));
    expect(visible.join('\n')).not.toContain('アシスタント');
  });

  it.each([
    ['assistant_approve', { ...basePending }],
    ['assistant_send', { ...basePending, draftReply: '下書き' }],
  ])('%sのチャンネル参加失敗はgalの保存済み文言を使う', async (actionId, pending) => {
    approvalStore.getPendingApproval.mockReturnValue(pending);
    const notInChannel = new Error('not_in_channel');
    notInChannel.code = 'not_in_channel';
    slackNotify.postBlockKit.mockRejectedValue(notInChannel);
    slackNotify.joinPublicChannel.mockRejectedValue(new Error('cannot join'));

    await app.trigger(actionId, makeBody(actionId, 'APPROVAL_JOIN_FAIL'));

    expect(blockKit.replaceActionsWithText).toHaveBeenCalledWith(
      expect.any(Array),
      galApproval.channelJoinFailureText,
    );
    expect(JSON.stringify(slackNotify.updateMessage.mock.calls)).not.toContain('チャンネルに参加できなかったます');
  });

  // =========================================================================
  // assistant_reject
  // =========================================================================

  describe('assistant_reject', () => {
    it('5. 未認可ユーザー → updateApprovalState が呼ばれない', async () => {
      const body = makeBody('assistant_reject', 'APPROVAL_2', 'UOTHER');
      await app.trigger('assistant_reject', body);

      expect(approvalStore.updateApprovalState).not.toHaveBeenCalled();
    });

    it('6. ハッピーパス → updateApprovalState("rejected") が呼ばれる', async () => {
      const body = makeBody('assistant_reject', 'APPROVAL_2');
      await app.trigger('assistant_reject', body);

      expect(approvalStore.updateApprovalState).toHaveBeenCalledWith('APPROVAL_2', 'rejected');
    });

    it('承認レコードが消えていても期限切れ表示へ更新し、profile復元や一般設定エラーを出さない', async () => {
      approvalStore.getPendingApproval.mockReturnValue(null);

      await app.trigger('assistant_reject', makeBody('assistant_reject', 'MISSING'));

      expect(mockRestoreBotProfileSnapshot).not.toHaveBeenCalled();
      expect(slackNotify.updateMessage).toHaveBeenCalledWith('CAPPROVAL', 'MSG_TS', '⏰ この承認リクエストは期限切れです。');
      expect(slackNotify.postMessage).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // assistant_instruct
  // =========================================================================

  describe('assistant_instruct', () => {
    it('7. 期限切れ (getPendingApproval が null) → ⏰ 期限切れメッセージで updateMessage', async () => {
      approvalStore.getPendingApproval.mockReturnValue(null);

      const body = makeBody('assistant_instruct', 'APPROVAL_3');
      await app.trigger('assistant_instruct', body);

      expect(slackNotify.updateMessage).toHaveBeenCalledWith(
        'CAPPROVAL',
        'MSG_TS',
        '⏰ この承認リクエストは期限切れです。'
      );
      expect(approvalStore.updateApprovalState).not.toHaveBeenCalled();
    });

    it('8. ハッピーパス → updateApprovalState("awaiting_instruction", { notifyTs: "MSG_TS" })', async () => {
      const body = makeBody('assistant_instruct', 'APPROVAL_3');
      await app.trigger('assistant_instruct', body);

      expect(approvalStore.updateApprovalState).toHaveBeenCalledWith(
        'APPROVAL_3',
        'awaiting_instruction',
        { notifyTs: 'MSG_TS' }
      );
    });
  });

  // =========================================================================
  // assistant_send
  // =========================================================================

  describe('assistant_send', () => {
    it('9. draftReply なし (pending が null) → ⏰ 期限切れメッセージで updateMessage', async () => {
      approvalStore.getPendingApproval.mockReturnValue(null);

      const body = makeBody('assistant_send', 'APPROVAL_4');
      await app.trigger('assistant_send', body);

      expect(slackNotify.updateMessage).toHaveBeenCalledWith(
        'CAPPROVAL',
        'MSG_TS',
        '⏰ この承認リクエストは期限切れです。'
      );
      expect(slackNotify.postBlockKit).not.toHaveBeenCalled();
    });

    it('10. ハッピーパス → originalChannel に postBlockKit・updateApprovalState("completed")', async () => {
      approvalStore.getPendingApproval.mockReturnValue({
        ...basePending,
        draftReply: 'こちらの回答です',
        draftToolCount: 2,
        draftDurationMs: 3000,
        draftCost: 0.02,
      });

      const body = makeBody('assistant_send', 'APPROVAL_4');
      await app.trigger('assistant_send', body);

      // 元チャンネルに postBlockKit で投稿すること
      expect(slackNotify.postBlockKit).toHaveBeenCalledWith(
        'C_GENERAL',
        expect.any(Array),
        expect.any(String),
        { thread_ts: '99.001' }
      );

      // completed 状態に更新すること
      expect(approvalStore.updateApprovalState).toHaveBeenCalledWith('APPROVAL_4', 'completed');
    });
  });

  // =========================================================================
  // assistant_redo
  // =========================================================================

  describe('assistant_redo', () => {
    it('11. ハッピーパス → updateApprovalState("awaiting_instruction", { draftReply: null })', async () => {
      const body = makeBody('assistant_redo', 'APPROVAL_5');
      await app.trigger('assistant_redo', body);

      expect(approvalStore.updateApprovalState).toHaveBeenCalledWith(
        'APPROVAL_5',
        'awaiting_instruction',
        { draftReply: null }
      );
    });
  });

  // =========================================================================
  // assistant_cancel
  // =========================================================================

  describe('assistant_cancel', () => {
    it('12. ハッピーパス → updateApprovalState("rejected")', async () => {
      const body = makeBody('assistant_cancel', 'APPROVAL_6');
      await app.trigger('assistant_cancel', body);

      expect(approvalStore.updateApprovalState).toHaveBeenCalledWith('APPROVAL_6', 'rejected');
    });

    it('承認レコードが消えていても期限切れ表示へ更新し、profile復元や一般設定エラーを出さない', async () => {
      approvalStore.getPendingApproval.mockReturnValue(null);

      await app.trigger('assistant_cancel', makeBody('assistant_cancel', 'MISSING'));

      expect(mockRestoreBotProfileSnapshot).not.toHaveBeenCalled();
      expect(slackNotify.updateMessage).toHaveBeenCalledWith('CAPPROVAL', 'MSG_TS', '⏰ この承認リクエストは期限切れです。');
      expect(slackNotify.postMessage).not.toHaveBeenCalled();
    });
  });
});
