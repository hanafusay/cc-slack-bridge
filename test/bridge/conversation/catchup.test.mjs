/**
 * test/bridge/conversation/catchup.test.mjs — catchupMissedMentions の timestamp 更新不変条件テスト
 *
 * 不変条件: listener.timestamp は「catchup が完走した時刻」のみを意味する。
 * - catchup が途中で throw したら timestamp は更新されない（失敗期間を次回回収するため）
 * - 完走したら now で更新される（ただし単調増加: 既存値より過去には戻さない）
 *
 * 背景: 2026-06-11、catchup 失敗中にライブイベント処理（message.mjs）が timestamp を
 * 前進させ、失敗期間の未返信メンションが永久に回収不能になる事故が発生。
 * message.mjs 側の二重更新は削除済み。このテストは catchup.mjs 側の不変条件を固定する。
 *
 * 外部依存はすべて vi.mock() でモック。実ファイル・実APIには触らない。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { logger } = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// --- モック宣言（vi.mock は巻き上げられるため、import より前に置く必要がある） ---

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
  };
});

vi.mock('../../../lib/bridge/slack/slack-notify.mjs', () => ({
  searchMessages: vi.fn(),
  getChannelHistory: vi.fn(),
  getThreadReplies: vi.fn(),
  getBotUserId: vi.fn(),
  getBotId: vi.fn(),
  fetchMessage: vi.fn(),
  postMessage: vi.fn(),
}));

vi.mock('../../../lib/config/config.mjs', () => ({
  AUTHORIZED_USER: 'UOWNER',
  OWNER_NAME: '担当者',
  DEFAULT_CHANNEL: 'CDEDICATED',
}));

vi.mock('../../../lib/bridge/approval/approval-store.mjs', () => ({
  getPendingApproval: vi.fn(),
}));

vi.mock('../../../lib/bridge/conversation/direct-receipt-store.mjs', () => ({
  directReceiptStore: {
    get: vi.fn(),
    isStaleProcessing: vi.fn(),
  },
}));

vi.mock('../../../lib/shared/logger.mjs', () => ({
  createLogger: vi.fn(() => logger),
}));

vi.mock('../../../lib/bridge/conversation/message-handler.mjs', () => ({
  handleMessage: vi.fn(),
}));

const mockPendingLocalReplyTasks = vi.fn(() => []);
const mockFindLocalReply = vi.fn(() => null);
vi.mock('../../../lib/bridge/integrations/local-replies.mjs', () => ({
  pendingLocalReplyTasks: (...args) => mockPendingLocalReplyTasks(...args),
  findLocalReply: (...args) => mockFindLocalReply(...args),
}));
vi.mock('../../../lib/config/allowlist.mjs', () => ({isAllowlisted: user => user === 'UOWNER'}));

// --- vi.mock() の後で動的 import してモック関数の参照を取得 ---

const fsMod = await import('fs');
const slackNotify = await import('../../../lib/bridge/slack/slack-notify.mjs');
const approvalStore = await import('../../../lib/bridge/approval/approval-store.mjs');
const { directReceiptStore } = await import('../../../lib/bridge/conversation/direct-receipt-store.mjs');
const messageHandler = await import('../../../lib/bridge/conversation/message-handler.mjs');
const { catchupMissedMentions, catchupLocalReplies } = await import('../../../lib/bridge/conversation/catchup.mjs');

// --- テスト本体 ---

describe('catchupMissedMentions', () => {
  // 既存 timestamp（過去の時刻）。readFileSync はこれを文字列で返す
  const PAST_TIMESTAMP = '1000000.0';

  beforeEach(() => {
    vi.clearAllMocks();
    mockPendingLocalReplyTasks.mockReturnValue([]);
    mockFindLocalReply.mockReturnValue(null);
    vi.unstubAllEnvs();
    vi.stubEnv('CC_SLACK_BRIDGE_PLATFORM', 'darwin');

    fsMod.readFileSync.mockReturnValue(PAST_TIMESTAMP);

    slackNotify.getBotUserId.mockResolvedValue('UBOTID');
    slackNotify.getBotId.mockResolvedValue('BBOTID');
    slackNotify.searchMessages.mockResolvedValue([]);
    slackNotify.getChannelHistory.mockResolvedValue([]);
    slackNotify.getThreadReplies.mockResolvedValue([]);
    slackNotify.fetchMessage.mockResolvedValue(null);

    approvalStore.getPendingApproval.mockReturnValue(null);
    directReceiptStore.get.mockReturnValue(null);
    directReceiptStore.isStaleProcessing.mockReturnValue(false);

    messageHandler.handleMessage.mockResolvedValue(undefined);
  });



  it('処理に失敗したメンションは、専用チャンネルで持ち主に1回だけ知らせる（黙って捨てない）', async () => {
    const failed = { ts: '2000000.5', channel: { id: 'CNOTJOINED' }, text: '担当者、確認お願いします', permalink: 'https://example.slack.com/archives/CNOTJOINED/p20000005' };
    // 前のテストが積んだ mockResolvedValueOnce が残るため、先に捨てる。
    slackNotify.searchMessages.mockReset();
    slackNotify.searchMessages.mockResolvedValue([failed]);
    slackNotify.postMessage.mockResolvedValue({});
    messageHandler.handleMessage.mockRejectedValue(Object.assign(new Error('channel_not_found'), { code: 'channel_not_found' }));

    await catchupMissedMentions();
    await catchupMissedMentions();

    expect(slackNotify.postMessage).toHaveBeenCalledTimes(1);
    const [channel, text] = slackNotify.postMessage.mock.calls[0];
    expect(channel).toBe('CDEDICATED');
    expect(text).toContain('<@UOWNER>');
    expect(text).toContain(failed.permalink);
    expect(text).not.toContain(failed.text);
  });

  it('Macでは既存のworkspace検索経路を維持する', async () => {
    await catchupMissedMentions();

    expect(slackNotify.getChannelHistory).not.toHaveBeenCalled();
    expect(slackNotify.searchMessages).toHaveBeenCalledWith('<@UBOTID>', { count: 15 });
    expect(slackNotify.searchMessages).toHaveBeenCalledWith('<@UOWNER>', { count: 15 });
    expect(slackNotify.searchMessages).toHaveBeenCalledWith('担当者', { count: 15 });
  });

  it('通常承認待ちのメンションはdirect receiptがなくても再回収しない', async () => {
    const mention = { ts: '2000000.6', channel: { id: 'C001' }, text: '<@UBOTID> 確認して' };
    slackNotify.searchMessages.mockReset();
    slackNotify.searchMessages.mockResolvedValue([mention]);
    approvalStore.getPendingApproval.mockImplementation((id) => id === 'C001:2000000.6' ? { state: 'awaiting_approval' } : null);

    await catchupMissedMentions();

    expect(approvalStore.getPendingApproval).toHaveBeenCalledWith('C001:2000000.6');
    expect(messageHandler.handleMessage).not.toHaveBeenCalled();
  });

  // 失敗時: 初期のSlack読取りがthrow → catchup はrejectし、timestampは更新されない。
  // 意図: 失敗時に起点が進むと、失敗した期間の未返信メンションが次回の回収対象から外れる。
  it('Slack読取りがthrowした場合、rejectしlistener.timestampを更新しない', async () => {
    slackNotify.getBotUserId.mockRejectedValue(new TypeError('fetch failed'));

    await expect(catchupMissedMentions()).rejects.toThrow('fetch failed');

    expect(fsMod.writeFileSync).not.toHaveBeenCalled();
  });

  // 成功時: 完走したら timestamp が now で更新される（単調増加: 既存の過去値 < now）
  it('完走した場合、listener.timestamp を現在時刻で更新する（単調増加）', async () => {
    // searchMessages は空配列（beforeEach のデフォルト）→ ループをスキップして完走

    await catchupMissedMentions();

    expect(fsMod.writeFileSync).toHaveBeenCalledOnce();
    const [path, value] = fsMod.writeFileSync.mock.calls[0];
    expect(path).toMatch(/data\/listener\.timestamp$/);
    // 書き込まれた値は既存の過去値より大きい（= 前進している）
    expect(parseFloat(value)).toBeGreaterThan(parseFloat(PAST_TIMESTAMP));
  });

  // 単調増加の逆方向ガード: 既存 timestamp が now より未来なら巻き戻さない
  it('既存 timestamp が now より未来の場合、巻き戻さない（書き込みしない）', async () => {
    // 終端の単調増加チェックで読む値を未来時刻にする
    const future = String(Date.now() / 1000 + 86400);
    fsMod.readFileSync.mockReturnValue(future);

    await catchupMissedMentions();

    expect(fsMod.writeFileSync).not.toHaveBeenCalled();
  });
});


describe('pending local reply catchup', () => {
  beforeEach(() => {
    vi.clearAllMocks(); vi.unstubAllEnvs();
    mockPendingLocalReplyTasks.mockReturnValue([{slackChannel:'CONE',slackThreadTs:'100.001',allowedUser:'UOWNER'}]);
    mockFindLocalReply.mockImplementation(message => message.user === 'UOWNER' ? {taskId:'abc'} : null);
    directReceiptStore.get.mockReturnValue(null);
    directReceiptStore.isStaleProcessing.mockReturnValue(false);
    slackNotify.getThreadReplies.mockResolvedValue([{user:'UOWNER',thread_ts:'100.001',ts:'101.001',text:'承認'}, {user:'OTHER',thread_ts:'100.001',ts:'102.001',text:'承認'}]);
    messageHandler.handleMessage.mockResolvedValue({status:'done'});
  });
  it('fetches all pages of only saved review threads and recovers the owner reply', async () => {
    await catchupLocalReplies();
    expect(slackNotify.getThreadReplies).toHaveBeenCalledWith('CONE','100.001',{allPages:true});
    expect(messageHandler.handleMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({user:'UOWNER',channel:'CONE',ts:'101.001'}), {requireDurableCompletion:true, requireSuccessfulDelivery:true});
  });
  it('recovers pending replies even on the first startup without a mention timestamp', async () => {
    fsMod.readFileSync.mockImplementationOnce(() => { throw new Error('missing timestamp'); });
    await catchupMissedMentions();
    expect(messageHandler.handleMessage).toHaveBeenCalledOnce();
  });
  it('skips completed replies and retries stale processing replies', async () => {
    directReceiptStore.get.mockReturnValue({state:'direct_done'});
    await catchupLocalReplies(); expect(messageHandler.handleMessage).not.toHaveBeenCalled();
    directReceiptStore.get.mockReturnValue({state:'direct_processing'});
    directReceiptStore.isStaleProcessing.mockReturnValue(true);
    await catchupLocalReplies(); expect(messageHandler.handleMessage).toHaveBeenCalledOnce();
  });
  it('retries an API failure next run without dispatching a partial response', async () => {
    slackNotify.getThreadReplies.mockRejectedValueOnce(new Error('API unavailable'));
    await catchupLocalReplies(); expect(messageHandler.handleMessage).not.toHaveBeenCalled();
    await catchupLocalReplies(); expect(messageHandler.handleMessage).toHaveBeenCalledOnce();
  });

});
