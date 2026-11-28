#!/usr/bin/env node

/**
 * scripts/verify/local-smoke.mjs — Slack・agent CLI・本番データへ触れないローカル smoke。
 * 実行時データは一時ディレクトリだけに書く。網羅的な回帰は `npm test`、実Slack確認は
 * CC_SLACK_BRIDGE_VERIFY_SLACK=1 を明示した scripts/verify/slack-bridge-e2e.mjs に分ける。
 */

import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'cc-slack-bridge-local-smoke-'));
process.env.CC_SLACK_BRIDGE_DATA_DIR = dataDir;

let passed = 0;
let failed = 0;
function assert(condition, label) {
  if (condition) {
    console.log(`  ✅ ${label}`);
    passed += 1;
  } else {
    console.error(`  ❌ ${label}`);
    failed += 1;
  }
}

try {
  const { parseMention, extractAttachments } = await import('../../lib/bridge/conversation/message-parser.mjs');
  const mention = parseMention('<@U0TESTBOT> 今日の議事録をまとめて', 'U0TESTBOT');
  assert(mention.mentioned && mention.cleanText === '今日の議事録をまとめて', 'parseMention strips the bot mention');
  assert(extractAttachments([{ author_name: 'Bob', title: 'Report', text: 'Body', original_url: 'https://example.com' }]).includes('Report'), 'extractAttachments includes attachment fields');

  const approvalStore = await import('../../lib/bridge/approval/approval-store.mjs');
  approvalStore.savePendingApproval('C:local', { state: 'awaiting_approval' });
  assert(approvalStore.getPendingApproval('C:local')?.state === 'awaiting_approval', 'ordinary approval stays readable');
  assert(!existsSync(join(dataDir, 'pending-approvals.json')), 'ordinary approval does not create durable receipt data');

  const { directReceiptStore } = await import('../../lib/bridge/conversation/direct-receipt-store.mjs');
  directReceiptStore.save('C:direct', { state: 'direct_done', deliverySucceeded: true }, { requireDisk: true });
  const receiptFile = JSON.parse(readFileSync(join(dataDir, 'pending-approvals.json'), 'utf8'));
  assert(receiptFile['C:direct']?.state === 'direct_done', 'direct completion receipt is durable in temporary storage');

  const { buildApprovalBlocks } = await import('../../lib/bridge/slack/block-kit.mjs');
  const blocks = buildApprovalBlocks({
    emoji: '🤖', userName: 'local-user', channelId: 'CLOCAL', channelName: 'local',
    mentionContent: 'local smoke', approvalId: 'CLOCAL:1.000000', mentionType: 'assistant', botDisplayName: 'test-bot',
    approval: { mentionSuffix: 'mention', approveButton: 'approve', instructionButton: 'instruct', rejectButton: 'reject', ownerRejectButton: 'owner reject' },
  });
  assert(blocks.some((block) => block.type === 'actions'), 'approval blocks render without Slack API access');

  const { PID_FILE } = await import('../../lib/runtime/process-manager.mjs');
  assert(PID_FILE.startsWith(dataDir), 'process manager state stays inside the temporary data directory');
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
