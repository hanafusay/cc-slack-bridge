/**
 * test/bridge/conversation/message.test.mjs — handleMessage のキャラクタリゼーションテスト
 *
 * 外部依存はすべて vi.mock() でモック。
 * リファクタリング前の振る舞いを記録するテスト。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { logger, config } = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  config: {
    approvalChannel: 'CAPPROVAL',
    defaultChannel: 'CDEDICATED',
    workspaceRuntime: null,
    allowlistedUsers: new Set(['UOWNER']),
  },
}));

const mockFindLocalReply = vi.fn();
vi.mock('../../../lib/bridge/integrations/local-replies.mjs', async (original) => ({
  ...await original(), buildLocalReplyContext: (_task, message) => JSON.stringify({slackReplyTs: message.ts}), findLocalReply: (...args) => mockFindLocalReply(...args),
}));

// --- モック宣言（vi.mock は巻き上げられるため、import より前に置く必要がある） ---

vi.mock('../../../lib/bridge/slack/slack-notify.mjs', () => ({
  getBotUserId: vi.fn(),
  getBotId: vi.fn(),
  getUserName: vi.fn(),
  postBlockKit: vi.fn(),
  postMessage: vi.fn(),
  addReaction: vi.fn(),
}));

vi.mock('../../../lib/agent/message-screener.mjs', () => ({
  screenMessage: vi.fn(),
}));

vi.mock('../../../lib/bridge/conversation/message-parser.mjs', () => ({
  // parseMention は実際のロジックを模倣: <@UBOTID> が含まれるか判定し、cleanText を返す
  parseMention: vi.fn((text, botUserId) => {
    const mentioned = text.includes(`<@${botUserId}>`);
    const cleanText = mentioned
      ? text.replace(new RegExp(`<@${botUserId}>\\s*`, 'g'), '').trim()
      : text;
    return { mentioned, cleanText };
  }),
  extractAttachments: vi.fn(),
  resolveSlackUrls: vi.fn(),
}));

vi.mock('../../../lib/bridge/conversation/file-extractor.mjs', () => ({
  extractFiles: vi.fn(),
}));

vi.mock('../../../lib/bridge/conversation/thread-store.mjs', () => ({
  getThread: vi.fn(),
}));

vi.mock('../../../lib/bridge/conversation/prompt-builder.mjs', () => ({
  buildFullPrompt: vi.fn(),
}));

vi.mock('../../../lib/bridge/conversation/executor.mjs', () => ({
  executeInThread: vi.fn(),
}));

vi.mock('../../../lib/bridge/approval/mention-notify.mjs', () => ({
  sendApprovalRequest: vi.fn(),
}));

const mockLoadBotProfile = vi.fn();
const mockRestoreBotProfileSnapshot = vi.fn();
vi.mock('../../../lib/config/bot-profile.mjs', () => ({
  loadBotProfile: (...args) => mockLoadBotProfile(...args),
  restoreBotProfileSnapshot: (...args) => mockRestoreBotProfileSnapshot(...args),
}));

vi.mock('../../../lib/bridge/approval/approval-store.mjs', () => ({
  findApprovalByNotifyTs: vi.fn(),
  getPendingApproval: vi.fn(),
  updateApprovalState: vi.fn(),
  savePendingApproval: vi.fn(),
}));

vi.mock('../../../lib/bridge/conversation/direct-receipt-store.mjs', () => ({
  directReceiptStore: {
    get: vi.fn(),
    save: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock('../../../lib/bridge/slack/block-kit.mjs', () => ({
  buildConfirmBlocks: vi.fn(),
}));

vi.mock('../../../lib/config/config.mjs', () => ({
  AUTHORIZED_USER: 'UOWNER',
  OWNER_NAME: '担当者',
  get APPROVAL_CHANNEL() { return config.approvalChannel; },
  get DEFAULT_CHANNEL() { return config.defaultChannel; },
  MENTION_NOTIFY_EXCLUDE: new Set(['UEXCLUDEDBOT']),
  defaults: { engine: 'codex' },
  getWorkspaceRuntimeConfig: vi.fn(() => config.workspaceRuntime),
}));

vi.mock('../../../lib/shared/logger.mjs', () => ({
  createLogger: vi.fn(() => logger),
}));

vi.mock('../../../lib/config/allowlist.mjs', () => ({
  isAllowlisted: vi.fn((userId) => config.allowlistedUsers.has(userId)),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    writeFileSync: vi.fn(),
  };
});

// --- vi.mock() の後で動的 import してモック関数の参照を取得 ---

const fsMod = await import('fs');
const slackNotify = await import('../../../lib/bridge/slack/slack-notify.mjs');
const messageScreener = await import('../../../lib/agent/message-screener.mjs');
const messageParser = await import('../../../lib/bridge/conversation/message-parser.mjs');
const fileExtractor = await import('../../../lib/bridge/conversation/file-extractor.mjs');
const threadStore = await import('../../../lib/bridge/conversation/thread-store.mjs');
const promptBuilder = await import('../../../lib/bridge/conversation/prompt-builder.mjs');
const executor = await import('../../../lib/bridge/conversation/executor.mjs');
const mentionNotify = await import('../../../lib/bridge/approval/mention-notify.mjs');
const approvalStore = await import('../../../lib/bridge/approval/approval-store.mjs');
const { directReceiptStore } = await import('../../../lib/bridge/conversation/direct-receipt-store.mjs');
const blockKit = await import('../../../lib/bridge/slack/block-kit.mjs');
const allowlistMod = await import('../../../lib/config/allowlist.mjs');
const { handleMessage } = await import('../../../lib/bridge/conversation/message-handler.mjs');

// --- テスト本体 ---

describe('handleMessage', () => {
  it('routes a saved owner reply without mention and passes reply ts to the skill', async () => {
    mockFindLocalReply.mockReturnValue({taskId:'abc', tenantId:'one'});
    await handleMessage({user:'UOWNER',channel:'CTEST',thread_ts:'100.001',ts:'101.001',text:'承認'});
    expect(executor.executeInThread).toHaveBeenCalledOnce();
    expect(promptBuilder.buildFullPrompt.mock.calls[0][0].content).toContain('"slackReplyTs":"101.001"');
  });
  it('accepts a saved owner reply in the otherwise ignored notification channel', async () => {
    mockFindLocalReply.mockReturnValue({taskId:'abc', tenantId:'one'});
    await handleMessage({user:'UOWNER',channel:'CAPPROVAL',thread_ts:'100.001',ts:'101.001',text:'承認'});
    expect(executor.executeInThread).toHaveBeenCalledOnce();
  });
  it('does not bypass the allowlist for an unmentioned reply', async () => {
    mockFindLocalReply.mockReturnValue({taskId:'abc', tenantId:'one'});
    await handleMessage({user:'OTHER',channel:'CTEST',thread_ts:'100.001',ts:'101.001',text:'承認'});
    expect(mockFindLocalReply).not.toHaveBeenCalled();
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });
  it('keeps workspace bot user restrictions for saved owner replies', async () => {
    mockFindLocalReply.mockReturnValue({taskId:'abc', tenantId:'one'});
    config.workspaceRuntime.bot.allowedUsers = ['OTHER'];
    await handleMessage({user:'UOWNER',channel:'CTEST',thread_ts:'100.001',ts:'101.001',text:'承認'});
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });
  it('does not route an already completed reply again', async () => {
    mockFindLocalReply.mockReturnValue({taskId:'abc', tenantId:'one'});
    directReceiptStore.get.mockReturnValueOnce({state:'direct_done'});
    expect(await handleMessage({user:'UOWNER',channel:'CTEST',thread_ts:'100.001',ts:'101.001',text:'承認'})).toEqual({status:'duplicate'});
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    directReceiptStore.get.mockReset();
    directReceiptStore.save.mockReset();
    directReceiptStore.delete.mockReset();
    mockFindLocalReply.mockReturnValue(null);
    vi.unstubAllEnvs();
    config.approvalChannel = 'CAPPROVAL';
    config.defaultChannel = 'CDEDICATED';
    config.allowlistedUsers = new Set(['UOWNER']);
    config.workspaceRuntime = {
      runtimeBot: 'legacy',
      bot: {
        id: 'legacy',
        profile: 'gal',
        allowedUsers: null,
        channelPolicy: 'all-visible',
        defaultWorkspace: 'legacy-default',
        unmappedChannelPolicy: 'use-default',
        channelOverrides: {},
      },
      workspaces: {
        'legacy-default': { cwd: '/workspace/legacy' },
      },
      enginePolicy: {
        engine: 'codex', streaming: false,
      },
      legacy: true,
    };

    // デフォルトのモック戻り値
    slackNotify.getBotUserId.mockResolvedValue('UBOTID');
    slackNotify.getBotId.mockResolvedValue('BBOTID');
    slackNotify.getUserName.mockResolvedValue('テストユーザー');
    slackNotify.postBlockKit.mockResolvedValue({});
    slackNotify.postMessage.mockResolvedValue({});
    slackNotify.addReaction.mockResolvedValue({});

    messageScreener.screenMessage.mockResolvedValue({
      classification: 'respond',
      reason: 'test',
    });

    messageParser.extractAttachments.mockReturnValue('');
    messageParser.resolveSlackUrls.mockResolvedValue('');

    fileExtractor.extractFiles.mockResolvedValue('');

    threadStore.getThread.mockReturnValue(null);

    promptBuilder.buildFullPrompt.mockResolvedValue('test prompt');

    executor.executeInThread.mockResolvedValue({
      result: { result: 'test' },
      durationMs: 100,
      cost: 0.01,
    });

    mentionNotify.sendApprovalRequest.mockResolvedValue({});
    mockLoadBotProfile.mockReturnValue({
      profile: {
        id: 'gal',
        displayName: 'ギャル',
        progress: { messages: ['進めてるよ'], interruptedText: '中断', interruptedNote: '中断したよ' },
        reactions: { started: 'sparkles', completed: 'tada', failed: 'warning' },
        notificationEmoji: '✨',
        screening: {
          ignoredReaction: 'eyes', ignoredLabel: '✨ 今回は返信しないよ',
          injectionReaction: 'no_entry_sign', injectionLabel: '🚨 インジェクションを検知したよ',
        },
      },
      personaPath: '/profiles/gal/persona.md',
    });
    mockRestoreBotProfileSnapshot.mockReturnValue({
      profile: {
        id: 'gal', displayName: 'ギャル', notificationEmoji: '✨',
        approval: { draftTitle: '📝 *ギャルの返信（下書き）*', replyUnavailableText: '返信なし', instructionFailedText: '失敗' },
      },
      personaText: 'ギャル人格',
    });

    approvalStore.findApprovalByNotifyTs.mockReturnValue(null);
    approvalStore.getPendingApproval.mockReturnValue(null);
    approvalStore.updateApprovalState.mockReturnValue(undefined);

    blockKit.buildConfirmBlocks.mockReturnValue([]);

  });







  it('Boltのライブイベント入口でfile_shareを通常の添付メッセージとして処理する', async () => {
    let callback;
    const app = { message: vi.fn((registered) => { callback = registered; }) };
    const { registerMessageHandler } = await import('../../../lib/bridge/conversation/message-handler.mjs');
    registerMessageHandler(app);

    await callback({
      message: {
        ts: 'ts-file-share', channel: 'CGENERAL', user: 'UOWNER',
        subtype: 'file_share', text: '<@UBOTID> 添付を読んで',
        files: [{ id: 'F_ONE', name: 'probe.png', filetype: 'png' }],
      },
    });

    expect(fileExtractor.extractFiles).toHaveBeenCalledWith([
      { id: 'F_ONE', name: 'probe.png', filetype: 'png' },
    ]);
    expect(executor.executeInThread).toHaveBeenCalledOnce();
  });

  // PATH A: 担当者メンション + @bot なし + 非 AUTHORIZED_USER → sendApprovalRequest(mentionType:'owner')
  it('PATH A: 担当者を含むメッセージ（非オーナー、botメンションなし）→ screenMessage → sendApprovalRequest(owner)', async () => {
    const message = {
      ts: 'ts-001',
      channel: 'CGENERAL',
      user: 'UOTHER',
      text: '担当者お願いします',
    };

    await handleMessage(message);

    expect(messageScreener.screenMessage).toHaveBeenCalledOnce();
    expect(mentionNotify.sendApprovalRequest).toHaveBeenCalledOnce();
    expect(mentionNotify.sendApprovalRequest).toHaveBeenCalledWith(
      expect.objectContaining({ mentionType: 'owner' })
    );
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });

  // 通知除外リストの送信者（example-bot 等の bot）→ 担当者メンションでも何もしない（260620 担当者指示）
  it('通知除外: MENTION_NOTIFY_EXCLUDE の送信者の担当者メンションは screenMessage も sendApprovalRequest も呼ばれない', async () => {
    const message = {
      ts: 'ts-exclude',
      channel: 'CGENERAL',
      user: 'UEXCLUDEDBOT',
      text: '担当者 出張手配が完了しました',
    };

    await handleMessage(message);

    expect(messageScreener.screenMessage).not.toHaveBeenCalled();
    expect(mentionNotify.sendApprovalRequest).not.toHaveBeenCalled();
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });

  // PATH A screened out: screenMessage が 'ignore' を返す → addReaction + postMessage、sendApprovalRequest は呼ばれない
  it('PATH A screened out: screenMessage が ignore → addReaction + postMessage、sendApprovalRequest は呼ばれない', async () => {
    messageScreener.screenMessage.mockResolvedValue({
      classification: 'ignore',
      reason: 'スパムっぽい',
    });

    const message = {
      ts: 'ts-002',
      channel: 'CGENERAL',
      user: 'UOTHER',
      text: '担当者見てください',
    };

    await handleMessage(message);

    // approval-store に screened_out として記録される（catchup 二重処理防止）
    expect(approvalStore.savePendingApproval).toHaveBeenCalledOnce();
    expect(approvalStore.savePendingApproval).toHaveBeenCalledWith(
      'CGENERAL:ts-002',
      expect.objectContaining({ state: 'screened_out', classification: 'ignore' })
    );
    expect(slackNotify.addReaction).toHaveBeenCalledOnce();
    expect(slackNotify.postMessage).toHaveBeenCalledOnce();
    expect(slackNotify.addReaction).toHaveBeenCalledWith('CGENERAL', 'ts-002', 'eyes');
    expect(slackNotify.postMessage.mock.calls[0][1]).toContain('✨ 今回は返信しないよ');
    expect(slackNotify.postMessage.mock.calls[0][1]).not.toContain('スキップしました');
    expect(mentionNotify.sendApprovalRequest).not.toHaveBeenCalled();
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });

  it('PATH B screened outでもPATH Aと同じgalスナップショットの反応と通知文を使う', async () => {
    messageScreener.screenMessage.mockResolvedValue({ classification: 'ignore', reason: '確認応答のみ' });

    await handleMessage({
      ts: 'ts-003-ignore', channel: 'CGENERAL', user: 'UOTHER', text: '<@UBOTID> 了解です',
    });

    expect(slackNotify.addReaction).toHaveBeenCalledWith('CGENERAL', 'ts-003-ignore', 'eyes');
    expect(slackNotify.postMessage.mock.calls[0][1]).toContain('✨ 今回は返信しないよ');
    expect(slackNotify.postMessage.mock.calls[0][1]).not.toContain('スキップしました');
    expect(mentionNotify.sendApprovalRequest).not.toHaveBeenCalled();
  });

  // PATH B: <@UBOTID> メンション + 非 AUTHORIZED_USER → screenMessage → sendApprovalRequest(mentionType:'assistant')
  it('PATH B: @bot メンション（非オーナー）→ screenMessage → sendApprovalRequest(assistant)', async () => {
    const message = {
      ts: 'ts-003',
      channel: 'CGENERAL',
      user: 'UOTHER',
      text: '<@UBOTID> 何か教えて',
    };

    await handleMessage(message);

    expect(messageScreener.screenMessage).toHaveBeenCalledOnce();
    expect(mentionNotify.sendApprovalRequest).toHaveBeenCalledOnce();
    expect(mentionNotify.sendApprovalRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        mentionType: 'assistant',
        executionSnapshot: expect.objectContaining({
          workspaceId: 'legacy-default',
          cwd: '/workspace/legacy',
          enginePolicy: expect.objectContaining({ engine: 'codex' }),
        }),
      })
    );
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });

  // PATH C: <@UBOTID> メンション + AUTHORIZED_USER → extractAttachments, extractFiles, resolveSlackUrls, buildFullPrompt, executeInThread
  it('PATH C: @bot メンション（オーナー）→ 直接応答パイプライン実行', async () => {
    const message = {
      ts: 'ts-004',
      channel: 'CGENERAL',
      user: 'UOWNER',
      text: '<@UBOTID> 現状整理して',
    };

    await expect(handleMessage(message)).resolves.toEqual({ status: 'done', approvalId: 'CGENERAL:ts-004' });

    expect(messageParser.extractAttachments).toHaveBeenCalledOnce();
    expect(fileExtractor.extractFiles).toHaveBeenCalledOnce();
    expect(messageParser.resolveSlackUrls).toHaveBeenCalledOnce();
    expect(promptBuilder.buildFullPrompt).toHaveBeenCalledOnce();
    expect(executor.executeInThread).toHaveBeenCalledOnce();
    expect(mentionNotify.sendApprovalRequest).not.toHaveBeenCalled();
  });

  it('passes one resolved workspace snapshot to the executor', async () => {
    config.workspaceRuntime = {
      runtimeBot: 'gal',
      bot: {
        id: 'gal',
        profile: 'gal',
        allowedUsers: ['UOWNER'],
        channelPolicy: 'configured-only',
        defaultWorkspace: null,
        unmappedChannelPolicy: 'reject',
        channelOverrides: { CGENERAL: 'workspace-a' },
      },
      workspaces: {
        'workspace-a': { cwd: '/Users/example/workspaces/workspace-a' },
      },
      enginePolicy: {
        engine: 'claude', listenerClaudeModel: 'sonnet', streaming: true,
      },
      legacy: false,
    };

    await handleMessage({
      ts: 'ts-workspace', channel: 'CGENERAL', user: 'UOWNER', text: '<@UBOTID> status',
    });

    expect(executor.executeInThread).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'workspace-a',
      cwd: '/Users/example/workspaces/workspace-a',
      enginePolicy: expect.objectContaining({ engine: 'claude', listenerClaudeModel: 'sonnet' }),
    }));
  });



  it('does not start or acknowledge the agent for an unmapped configured-only channel', async () => {
    config.workspaceRuntime = {
      runtimeBot: 'gal',
      bot: {
        id: 'gal', profile: 'gal', allowedUsers: ['UOWNER'],
        channelPolicy: 'configured-only', defaultWorkspace: null,
        unmappedChannelPolicy: 'reject', channelOverrides: {},
      },
      workspaces: { 'workspace-main': { cwd: '/Users/example/workspaces/workspace-main' } },
      enginePolicy: { engine: 'codex', streaming: true },
      legacy: false,
    };

    await expect(handleMessage({
      ts: 'ts-unmapped', channel: 'CUNMAPPED', user: 'UOWNER', text: '<@UBOTID> status',
    })).resolves.toEqual({ status: 'ignored', reason: 'channel_not_configured' });

    expect(directReceiptStore.save).not.toHaveBeenCalled();
    expect(executor.executeInThread).not.toHaveBeenCalled();
    expect(slackNotify.postMessage).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith('Workspace route rejected', {
      channel: 'CUNMAPPED',
      reason: 'channel_not_configured',
    });
  });

  it('keeps bot-specific allowed users narrower than the shared allowlist', async () => {
    config.allowlistedUsers.add('UCOLLEAGUE');
    config.workspaceRuntime = {
      runtimeBot: 'gal',
      bot: {
        id: 'gal', profile: 'gal', allowedUsers: ['UOWNER'],
        channelPolicy: 'configured-only', defaultWorkspace: null,
        unmappedChannelPolicy: 'reject', channelOverrides: { CGENERAL: 'workspace-main' },
      },
      workspaces: { 'workspace-main': { cwd: '/Users/example/workspaces/workspace-main' } },
      enginePolicy: { engine: 'codex', streaming: true },
      legacy: false,
    };

    await handleMessage({
      ts: 'ts-bot-policy', channel: 'CGENERAL', user: 'UCOLLEAGUE', text: '<@UBOTID> status',
    });

    expect(mentionNotify.sendApprovalRequest).toHaveBeenCalledOnce();
    expect(mentionNotify.sendApprovalRequest).toHaveBeenCalledWith(expect.objectContaining({
      executionSnapshot: {
        workspaceId: 'workspace-main',
        cwd: '/Users/example/workspaces/workspace-main',
        enginePolicy: { engine: 'codex', streaming: true },
      },
    }));
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });

  // 応答ポリシー anyone（要求11・ADR-017）: workspaceでコンテキストが分離されているため、
  // そのチャンネルに投稿できる人なら誰でも承認フローなしで直接応答する。
  it('anyoneポリシーのworkspaceでは許可リスト外ユーザーの@botメンションに直接応答する', async () => {
    config.workspaceRuntime = {
      runtimeBot: 'helper',
      bot: {
        id: 'helper', profile: 'gal', allowedUsers: ['UOWNER'],
        channelPolicy: 'configured-only', defaultWorkspace: null,
        unmappedChannelPolicy: 'reject', channelOverrides: { CADMIN: 'workspace-b' },
      },
      workspaces: { 'workspace-b': { cwd: '/Users/example/workspaces/workspace-b', respondPolicy: 'anyone' } },
      enginePolicy: { engine: 'codex', streaming: true },
      legacy: false,
    };

    await handleMessage({
      ts: 'ts-anyone-direct', channel: 'CADMIN', user: 'UCOLLEAGUE', text: '<@UBOTID> status',
    });

    // スクリーニングは維持する（オープンチャンネルの挨拶・インジェクション選別）が、
    // 承認フローには乗せず直接応答する。
    expect(messageScreener.screenMessage).toHaveBeenCalledOnce();
    expect(mentionNotify.sendApprovalRequest).not.toHaveBeenCalled();
    expect(executor.executeInThread).toHaveBeenCalledOnce();
  });

  it('anyoneポリシーでもスクリーニングがignoreなら応答しない', async () => {
    messageScreener.screenMessage.mockResolvedValue({ classification: 'ignore', reason: 'greeting' });
    config.workspaceRuntime = {
      runtimeBot: 'helper',
      bot: {
        id: 'helper', profile: 'gal', allowedUsers: ['UOWNER'],
        channelPolicy: 'configured-only', defaultWorkspace: null,
        unmappedChannelPolicy: 'reject', channelOverrides: { CADMIN: 'workspace-b' },
      },
      workspaces: { 'workspace-b': { cwd: '/Users/example/workspaces/workspace-b', respondPolicy: 'anyone' } },
      enginePolicy: { engine: 'codex', streaming: true },
      legacy: false,
    };

    await handleMessage({
      ts: 'ts-anyone-screened', channel: 'CADMIN', user: 'UCOLLEAGUE', text: '<@UBOTID> こんにちは',
    });

    expect(mentionNotify.sendApprovalRequest).not.toHaveBeenCalled();
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });

  it('listedポリシーを明示したworkspaceでは許可リスト外ユーザーは従来どおり承認フローに乗る', async () => {
    config.workspaceRuntime = {
      runtimeBot: 'helper',
      bot: {
        id: 'helper', profile: 'gal', allowedUsers: ['UOWNER'],
        channelPolicy: 'configured-only', defaultWorkspace: null,
        unmappedChannelPolicy: 'reject', channelOverrides: { CGENERAL: 'workspace-main' },
      },
      workspaces: { 'workspace-main': { cwd: '/Users/example/workspaces/workspace-main', respondPolicy: 'listed' } },
      enginePolicy: { engine: 'codex', streaming: true },
      legacy: false,
    };

    await handleMessage({
      ts: 'ts-listed-approval', channel: 'CGENERAL', user: 'UCOLLEAGUE', text: '<@UBOTID> status',
    });

    expect(mentionNotify.sendApprovalRequest).toHaveBeenCalledOnce();
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });

  it('rejects an unmapped configured-only channel before creating an approval request', async () => {
    config.workspaceRuntime = {
      runtimeBot: 'gal',
      bot: {
        id: 'gal', profile: 'gal', allowedUsers: ['UOWNER'],
        channelPolicy: 'configured-only', defaultWorkspace: null,
        unmappedChannelPolicy: 'reject', channelOverrides: {},
      },
      workspaces: { 'workspace-main': { cwd: '/Users/example/workspaces/workspace-main' } },
      enginePolicy: { engine: 'codex', streaming: true },
      legacy: false,
    };

    await expect(handleMessage({
      ts: 'ts-unmapped-approval', channel: 'CUNMAPPED', user: 'UOTHER', text: '<@UBOTID> status',
    })).resolves.toEqual({ status: 'ignored', reason: 'channel_not_configured' });

    expect(mentionNotify.sendApprovalRequest).not.toHaveBeenCalled();
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });

  it('一つのprofileスナップショットを直接応答のpromptと実行に渡す', async () => {
    const snapshot = {
      profile: {
        id: 'gal', displayName: 'ギャル',
        progress: { messages: ['進めてるよ'], interruptedText: '中断', interruptedNote: '中断したよ' },
        reactions: { started: 'sparkles', completed: 'tada', failed: 'warning' }, notificationEmoji: '✨',
      },
      personaPath: '/profiles/gal/persona.md',
    };
    mockLoadBotProfile.mockReturnValue(snapshot);
    const message = {
      ts: 'ts-profile-snapshot', channel: 'CGENERAL', user: 'UOWNER', text: '<@UBOTID> 現状整理して',
    };

    await handleMessage(message);

    expect(mockLoadBotProfile).toHaveBeenCalledTimes(1);
    expect(promptBuilder.buildFullPrompt).toHaveBeenCalledWith(expect.objectContaining({ botProfile: snapshot }));
    expect(executor.executeInThread).toHaveBeenCalledWith(expect.objectContaining({ botProfile: snapshot }));
  });

  it('profile読み込みに失敗したらagentを起動せず、固定warningと一般エラーだけを返す', async () => {
    mockLoadBotProfile.mockImplementationOnce(() => {
      throw new Error('Invalid bot profile: persona file is missing: /private/gal/persona.md');
    });
    const message = {
      ts: 'ts-profile-error', channel: 'CGENERAL', user: 'UOWNER', text: '<@UBOTID> 現状整理して',
    };

    await expect(handleMessage(message)).resolves.toEqual({ status: 'profile_error' });

    expect(executor.executeInThread).not.toHaveBeenCalled();
    expect(slackNotify.addReaction).toHaveBeenCalledWith('CGENERAL', 'ts-profile-error', 'warning');
    expect(slackNotify.postMessage).toHaveBeenCalledWith(
      'CGENERAL',
      '⚠️ Botの設定を読み込めません。管理者に連絡してください。',
      { thread_ts: 'ts-profile-error' },
    );
    expect(JSON.stringify(slackNotify.postMessage.mock.calls)).not.toContain('/private/gal/persona.md');
  });



  it('厳格配送のdurable経路では保存済みdirect_doneを再実行せずduplicateとして成功する', async () => {
    directReceiptStore.get.mockReturnValue({ state: 'direct_done' });
    const message = {
      ts: '1780000000.000100',
      channel: 'C001',
      user: 'UOWNER',
      text: '<@UBOTID> retry',
    };

    await expect(handleMessage(message, { requireDurableCompletion: true, eventId: 'Ev001' }))
      .resolves.toEqual({ status: 'duplicate', approvalId: 'C001:1780000000.000100' });

    expect(executor.executeInThread).not.toHaveBeenCalled();
    expect(directReceiptStore.save).not.toHaveBeenCalled();
  });

  it('厳格配送のdurable経路は処理中と完了をディスク必須で保存する', async () => {
    const message = {
      ts: '1780000000.000101',
      channel: 'C001',
      user: 'UOWNER',
      text: '<@UBOTID> durable',
    };

    await expect(handleMessage(message, {
      requireDurableCompletion: true,
      requireSuccessfulDelivery: true,
      eventId: 'Ev002',
    }))
      .resolves.toEqual({ status: 'done', approvalId: 'C001:1780000000.000101' });

    expect(directReceiptStore.save).toHaveBeenNthCalledWith(
      1,
      'C001:1780000000.000101',
      { state: 'direct_processing', channel: 'C001' },
      { requireDisk: true },
    );
    expect(directReceiptStore.save).toHaveBeenNthCalledWith(
      2,
      'C001:1780000000.000101',
      { state: 'direct_done', channel: 'C001' },
      { requireDisk: true },
    );
    expect(executor.executeInThread).toHaveBeenCalledWith(expect.objectContaining({
      requireSuccessfulDelivery: true,
    }));
    expect(logger.info).toHaveBeenCalledWith('Queued message received', {
      eventId: 'Ev002',
      approvalId: 'C001:1780000000.000101',
    });
  });

  it('厳格配送のdurable経路はdirect_doneの永続化に失敗したら成功として返さない', async () => {
    directReceiptStore.save
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce((_id, data) => {
        if (data.state === 'direct_done') throw new Error('disk unavailable');
      });
    const message = {
      ts: '1780000000.000103',
      channel: 'C001',
      user: 'UOWNER',
      text: '<@UBOTID> durable write',
    };

    await expect(handleMessage(message, { requireDurableCompletion: true, eventId: 'Ev004' }))
      .rejects.toThrow('disk unavailable');

    expect(directReceiptStore.delete).toHaveBeenCalledWith('C001:1780000000.000103');
  });

  it('Slack返信後かつdirect_done保存前の注入クラッシュは、同じevent_idの再配信で再実行される', async () => {
    const message = {
      ts: '1780000000.000102',
      channel: 'C001',
      user: 'UOWNER',
      text: '<@UBOTID> do-not-log-this-slack-text',
    };
    const crash = new Error('simulated post-reply crash');

    await expect(handleMessage(message, {
      requireDurableCompletion: true,
      eventId: 'Ev003',
      beforeDirectDone: () => { throw crash; },
    })).rejects.toThrow(crash);

    await expect(handleMessage(message, {
      requireDurableCompletion: true,
      eventId: 'Ev003',
    })).resolves.toEqual({ status: 'done', approvalId: 'C001:1780000000.000102' });

    expect(executor.executeInThread).toHaveBeenCalledTimes(2);
    expect(directReceiptStore.save).toHaveBeenCalledTimes(3);
    expect(directReceiptStore.delete).toHaveBeenCalledWith('C001:1780000000.000102');
    const queuedLogs = logger.info.mock.calls.filter(([message]) => message === 'Queued message received');
    expect(queuedLogs).toHaveLength(2);
    expect(queuedLogs.map(([, metadata]) => metadata)).toEqual([
      { eventId: 'Ev003', approvalId: 'C001:1780000000.000102' },
      { eventId: 'Ev003', approvalId: 'C001:1780000000.000102' },
    ]);
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('do-not-log-this-slack-text');
  });

  // APPROVAL_CHANNEL non-instruction: チャンネルが CAPPROVAL かつ awaiting_instruction でない → 何もしない
  it('APPROVAL_CHANNEL non-instruction: CAPPROVAL チャンネルで awaiting_instruction なし → スキップ', async () => {
    // findApprovalByNotifyTs は state が awaiting_instruction でないものを返す
    approvalStore.findApprovalByNotifyTs.mockReturnValue({
      id: 'approval-1',
      data: { state: 'awaiting_confirm' },
    });

    const message = {
      ts: 'ts-005',
      channel: 'CAPPROVAL',
      thread_ts: 'parent-ts',
      user: 'UOWNER',
      text: '何か返信',
    };

    await handleMessage(message);

    expect(executor.executeInThread).not.toHaveBeenCalled();
    expect(mentionNotify.sendApprovalRequest).not.toHaveBeenCalled();
    expect(promptBuilder.buildFullPrompt).not.toHaveBeenCalled();
  });

  // No mention: 担当者も @bot もない → 何もしない
  it('No mention: 担当者も @bot メンションもない → すべてスキップ', async () => {
    const message = {
      ts: 'ts-006',
      channel: 'CGENERAL',
      user: 'UOTHER',
      text: 'こんにちは、天気がいいですね',
    };

    await handleMessage(message);

    expect(messageScreener.screenMessage).not.toHaveBeenCalled();
    expect(mentionNotify.sendApprovalRequest).not.toHaveBeenCalled();
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });

  // Instruction reply: CAPPROVAL + thread_ts + AUTHORIZED_USER + awaiting_instruction → buildFullPrompt(instruction 付き)
  it('Instruction reply: CAPPROVAL + awaiting_instruction → buildFullPrompt に instruction パラメータが渡される', async () => {
    const snapshot = {
      profile: {
        id: 'gal', displayName: 'ギャル',
        approval: {
          draftTitle: '📝 *ギャルの返信（下書き）*', replyUnavailableText: '返信なし', instructionFailedText: '失敗',
        },
      },
      personaPath: '/profiles/gal/persona.md',
    };
    mockRestoreBotProfileSnapshot.mockReturnValue(snapshot);
    approvalStore.findApprovalByNotifyTs.mockReturnValue({
      id: 'approval-2',
      data: {
        state: 'awaiting_instruction',
        originalChannel: 'CORIGINAL',
        originalThreadTs: 'original-thread-ts',
        originalUserName: '申請者さん',
        originalUser: 'UAPPLICANT',
        mentionContent: '確認をお願いします',
        originalMessage: {
          attachments: [],
          files: [],
          ts: 'orig-ts',
          thread_ts: null,
        },
        botProfileSnapshot: { snapshotVersion: 1, profile: { id: 'gal' }, personaText: 'ギャル人格' },
        executionSnapshot: {
          workspaceId: 'workspace-a',
          cwd: '/Users/example/workspaces/workspace-a',
          enginePolicy: { engine: 'codex', streaming: true },
        },
      },
    });

    const instruction = 'OK、承認してあげて';
    const message = {
      ts: 'ts-007',
      channel: 'CAPPROVAL',
      thread_ts: 'notify-thread-ts',
      user: 'UOWNER',
      text: instruction,
    };

    await handleMessage(message);

    expect(promptBuilder.buildFullPrompt).toHaveBeenCalledOnce();
    expect(promptBuilder.buildFullPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ instruction, botProfile: snapshot })
    );
    expect(executor.executeInThread).toHaveBeenCalledWith(expect.objectContaining({
      botProfile: snapshot,
      workspaceId: 'workspace-a',
      cwd: '/Users/example/workspaces/workspace-a',
      enginePolicy: { engine: 'codex', streaming: true },
    }));
    expect(mockLoadBotProfile).not.toHaveBeenCalled();
    expect(mockRestoreBotProfileSnapshot).toHaveBeenCalledWith(expect.objectContaining({ profile: { id: 'gal' } }));
  });

  // 許可リスト内ユーザー（非 AUTHORIZED_USER）からの @アシスタントメンション → 直接応答
  it('許可リスト内ユーザーが @アシスタントメンション → 直接応答（承認フロー・スクリーニング経由しない）', async () => {
    // UTRUSTED は許可リスト内とみなす
    allowlistMod.isAllowlisted.mockImplementation((u) => u === 'UOWNER' || u === 'UTRUSTED');

    const message = {
      ts: 'ts-trusted-001',
      channel: 'CGENERAL',
      user: 'UTRUSTED',
      text: '<@UBOTID> よろしく',
    };

    await handleMessage(message);

    // 直接 executor に流れる(承認フローではない)。オーナー同様スクリーニングも免除（260718）
    expect(executor.executeInThread).toHaveBeenCalledOnce();
    expect(mentionNotify.sendApprovalRequest).not.toHaveBeenCalled();
    expect(messageScreener.screenMessage).not.toHaveBeenCalled();
  });

  // 許可リスト内の人間は挨拶だけでも応答する（スクリーニング免除のため ignore 判定が発生しない）
  it('許可リスト内ユーザーの挨拶のみメッセージ → screened out されず直接応答', async () => {
    allowlistMod.isAllowlisted.mockImplementation((u) => u === 'UOWNER' || u === 'UTRUSTED');
    // スクリーナーが仮に呼ばれたら ignore を返す設定にしておき、呼ばれないことで応答を確認
    messageScreener.screenMessage.mockResolvedValue({
      classification: 'ignore',
      reason: '挨拶のみ',
    });

    const message = {
      ts: 'ts-trusted-003',
      channel: 'CGENERAL',
      user: 'UTRUSTED',
      text: '<@UBOTID> よう',
    };

    await handleMessage(message);

    expect(messageScreener.screenMessage).not.toHaveBeenCalled();
    expect(executor.executeInThread).toHaveBeenCalledOnce();
  });

  // 許可リスト内でも bot はスクリーニングを通す（bot 同士の無限ループ防止）
  it('許可リスト内 bot（bot_id あり）の確認応答 → スクリーニングで screened out', async () => {
    allowlistMod.isAllowlisted.mockImplementation((u) => u === 'UOWNER' || u === 'UTRUSTEDBOT');
    messageScreener.screenMessage.mockResolvedValue({
      classification: 'ignore',
      reason: '確認応答のみ',
    });

    const message = {
      ts: 'ts-trustedbot-001',
      channel: 'CGENERAL',
      user: 'UTRUSTEDBOT',
      bot_id: 'BTRUSTED',
      text: '<@UBOTID> 承知しました',
    };

    await handleMessage(message);

    expect(messageScreener.screenMessage).toHaveBeenCalledOnce();
    expect(executor.executeInThread).not.toHaveBeenCalled();
    expect(mentionNotify.sendApprovalRequest).not.toHaveBeenCalled();
  });

  // エンジン切替後の古いスレッド: claude の保存セッションを codex で resume せず、
  // かつ差分文脈にしない。意図: 新規 codex セッションには過去会話が無いため、
  // lastProcessedTs で親投稿を落とすと「修正して対応して」の対象が分からなくなる。
  it('現在engineのsessionが無い場合は他engineを残したまま全履歴つき新規セッションとして扱う', async () => {
    threadStore.getThread.mockReturnValue({
      workspaceId: 'legacy-default',
      sessions: { claude: { sessionId: 'old-claude-session', lastProcessedTs: '100.000000' } },
    });

    const message = {
      ts: '200.000000',
      channel: 'CGENERAL',
      thread_ts: 'thread-001',
      user: 'UOWNER',
      text: '<@UBOTID> 修正して対応して',
    };

    await handleMessage(message);

    expect(promptBuilder.buildFullPrompt).toHaveBeenCalledWith(
      expect.not.objectContaining({ lastProcessedTs: '100.000000' })
    );
    expect(executor.executeInThread).toHaveBeenCalledWith(
      expect.not.objectContaining({ sessionId: 'old-claude-session' })
    );
    expect(threadStore.getThread).toHaveBeenCalledWith('CGENERAL', 'thread-001');
  });

  // 許可リスト内ユーザーが「担当者」と発言（@アシスタントなし）→ 何もしない
  it('許可リスト内ユーザーが「担当者」と発言（@bot なし）→ 何もしない', async () => {
    allowlistMod.isAllowlisted.mockImplementation((u) => u === 'UOWNER' || u === 'UTRUSTED');

    const message = {
      ts: 'ts-trusted-002',
      channel: 'CGENERAL',
      user: 'UTRUSTED',
      text: '担当者お願いします',
    };

    await handleMessage(message);

    expect(messageScreener.screenMessage).not.toHaveBeenCalled();
    expect(mentionNotify.sendApprovalRequest).not.toHaveBeenCalled();
    expect(executor.executeInThread).not.toHaveBeenCalled();
  });

  // timestamp 二重更新禁止: Bolt コールバック経由でもライブイベント処理で listener.timestamp を書き込まない
  // 意図: listener.timestamp は catchup が完走した時刻のみを意味する。ライブイベント処理で
  // 更新すると、catchup 失敗中に起点が進んで失敗期間の未返信メンションが永久に回収不能になる
  // （2026-06-11 実例）。
  it('registerMessageHandler が登録するコールバックがメッセージ処理成功後に writeFileSync を呼ばない', async () => {
    // app.message に渡されたコールバックを捕捉するモック app
    let capturedCallback;
    const mockApp = {
      message: vi.fn((cb) => { capturedCallback = cb; }),
    };

    const { registerMessageHandler } = await import('../../../lib/bridge/conversation/message-handler.mjs');
    registerMessageHandler(mockApp);

    expect(capturedCallback).toBeDefined();

    // オーナーからの @アシスタントメンション（handleMessage が executeInThread まで到達するケース）
    const message = {
      ts: 'ts-no-write',
      channel: 'CGENERAL',
      user: 'UOWNER',
      text: '<@UBOTID> タイムスタンプ書かないで',
    };

    await capturedCallback({ message });

    expect(executor.executeInThread).toHaveBeenCalledOnce();
    // ライブイベント処理では listener.timestamp を絶対に書かない
    expect(fsMod.writeFileSync).not.toHaveBeenCalled();
  });

  // Duplicate guard: 同じ ts を並行に2回呼んでも executeInThread は1回だけ
  it('Duplicate guard: 同じ ts を同時に2回呼んでも executeInThread は1回だけ呼ばれる', async () => {
    // executeInThread を遅延させて並行処理の重複を再現する
    // resolveFirst が設定されるまでポーリングして resolve を確実に呼ぶ
    let resolveFirst;
    executor.executeInThread.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFirst = () =>
            resolve({ result: { result: 'test' }, durationMs: 100, cost: 0.01 });
        })
    );

    const message = {
      ts: 'ts-dup',
      channel: 'CGENERAL',
      user: 'UOWNER',
      text: '<@UBOTID> 重複テスト',
    };

    // 2回同時に呼び出す（p2 は processing Set にブロックされてすぐ return する）
    const p1 = handleMessage(message);
    const p2 = handleMessage(message);

    // p1 が executeInThread に到達して resolveFirst がセットされるまで待つ
    const waitForResolve = async () => {
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 10));
        if (resolveFirst) {
          resolveFirst();
          return;
        }
      }
      throw new Error('executeInThread が呼ばれなかった');
    };

    await Promise.all([waitForResolve(), p1, p2]);

    // executeInThread は1回しか呼ばれないはず（2回目は重複ガードでスキップ）
    expect(executor.executeInThread).toHaveBeenCalledTimes(1);
  }, 10000);

});
