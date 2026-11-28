import { describe, it, expect } from 'vitest';

import { buildApprovalBlocks, buildConfirmBlocks } from '../../../lib/bridge/slack/block-kit.mjs';
import { loadBotProfile } from '../../../lib/config/bot-profile.mjs';
import { join } from 'node:path';

const repoRoot = join(import.meta.dirname, '..', '..', '..');

describe('buildApprovalBlocks', () => {
  it('メンション通知に元スレッドへのリンクを表示する', () => {
    const blocks = buildApprovalBlocks({
      emoji: '🤖',
      userName: 'Taro Example/架空 太郎(例)',
      channelId: 'C0EXAMPLE07',
      channelName: 'bot-mentions',
      mentionContent: '確認お願いします',
      messageUrl: 'https://example.slack.com/archives/C0EXAMPLE07/p1700000000000001',
      approvalId: 'C0EXAMPLE07:1700000000.000001',
      mentionType: 'owner',
      botDisplayName: 'アシスタント',
      approval: loadBotProfile({ profileId: 'assistant', platform: 'macos', repoRoot }).profile.approval,
    });

    expect(blocks[0].text.text).toContain('<https://example.slack.com/archives/C0EXAMPLE07/p1700000000000001|元スレッド>');
    expect(blocks[0].text.text).toContain('担当者にメンションしました');
  });

  it('galの承認ボタンと下書き見出しにアシスタント表記を混ぜない', () => {
    const gal = loadBotProfile({ profileId: 'gal', platform: 'macos', repoRoot });
    const blocks = buildApprovalBlocks({
      emoji: gal.profile.notificationEmoji,
      userName: '依頼者', channelId: 'C1', channelName: '依頼', mentionContent: '確認して',
      approvalId: 'C1:1', mentionType: 'assistant', botDisplayName: gal.profile.displayName,
      approval: gal.profile.approval,
    });
    const confirm = buildConfirmBlocks({ previewText: 'できたよ', approvalId: 'C1:1', approval: gal.profile.approval });
    const visibleText = JSON.stringify([blocks, confirm]);

    expect(blocks[1].elements.map((element) => element.text.text)).toEqual([
      gal.profile.approval.approveButton,
      gal.profile.approval.instructionButton,
      gal.profile.approval.rejectButton,
    ]);
    expect(confirm[0].text.text).toContain(gal.profile.approval.draftTitle);
    expect(confirm[1].elements.map((element) => element.text.text)).toEqual([
      gal.profile.approval.sendButton,
      gal.profile.approval.redoButton,
      gal.profile.approval.cancelButton,
    ]);
    expect(blocks[0].text.text).toContain(`ギャルに${gal.profile.approval.mentionSuffix}`);
    expect(blocks[0].text.text).not.toContain('メンションしました');
    expect(visibleText).not.toContain('アシスタント');
  });

  it('担当者メンションの却下ボタンはAssistantの既存文言を維持し、galでは専用文言を使う', () => {
    const assistant = loadBotProfile({ profileId: 'assistant', platform: 'macos', repoRoot });
    const gal = loadBotProfile({ profileId: 'gal', platform: 'macos', repoRoot });
    const buildOwnerBlocks = (botProfile) => buildApprovalBlocks({
      emoji: '📣', userName: '依頼者', channelId: 'C1', channelName: '依頼', mentionContent: '担当者へ',
      approvalId: 'C1:1', mentionType: 'owner', botDisplayName: botProfile.profile.displayName,
      approval: botProfile.profile.approval,
    });

    expect(buildOwnerBlocks(assistant)[1].elements[2].text.text).toBe('❌ 今回は見送る');
    expect(buildOwnerBlocks(gal)[1].elements[2].text.text).toBe(gal.profile.approval.ownerRejectButton);
    expect(buildOwnerBlocks(gal)[1].elements[2].text.text).not.toContain('アシスタント');
  });
});
