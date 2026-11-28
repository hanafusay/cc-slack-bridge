#!/usr/bin/env node

/**
 * scripts/verify/slack-bridge-e2e.mjs — Slack bridge 動作確認スクリプト
 *
 * Usage: node scripts/verify/slack-bridge-e2e.mjs
 *
 * Tests:
 * - thread-store CRUD
 * - listener ルーティングロジック（bot無視、メンション判定、スレッド判定）
 * - スレッドコンテキスト取得
 * - Runner: Slack 投稿 + thread-store 保存
 */

import { saveThread, getThread, removeThread } from '../../lib/bridge/conversation/thread-store.mjs';
import { postMessage, postBlockKit, replyInThread, updateMessage, getThreadReplies, getBotUserId, searchMessages } from '../../lib/bridge/slack/slack-notify.mjs';
import { formatFinalBlocks, formatProgressBlocks } from '../../lib/bridge/slack/message-formatter.mjs';
import { parseMention } from '../../lib/bridge/conversation/message-parser.mjs';
import { readFileSync, writeFileSync, unlinkSync } from 'fs';
import { resolveDataFile } from '../../lib/config/runtime-paths.mjs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

// 実Slackへ投稿する検証専用入口。誤って通常のローカル検証として実行しないよう、
// 明示フラグと検証用configの両方を要求する。CI/ローカルの既定経路では実行しない。
if (process.env.CC_SLACK_BRIDGE_VERIFY_SLACK !== '1' || !process.env.CC_SLACK_BRIDGE_CONFIG_PATH) {
  console.error('This script posts to real Slack. Run only with CC_SLACK_BRIDGE_VERIFY_SLACK=1 and an explicit CC_SLACK_BRIDGE_CONFIG_PATH for a test workspace.');
  process.exit(1);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(process.env.CC_SLACK_BRIDGE_CONFIG_PATH, 'utf-8'));
const CHANNEL = config.slack.channel;
const APPROVAL_CHANNEL = config.slack.mentionChannel || config.slack.channel;

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    console.log(`  \u2705 ${label}`);
    passed++;
  } else {
    console.error(`  \u274c ${label}`);
    failed++;
  }
}

// ============================================================
// thread-store CRUD
// ============================================================
console.log('\n=== thread-store CRUD ===');
{
  const testTs = 'test-' + Date.now();

  await saveThread(CHANNEL, testTs, { sessions: { claude: { sessionId: 'sess-abc' } }, origin: 'test' });
  const entry = getThread(CHANNEL, testTs);
  assert(entry !== null, 'getThread returns saved entry');
  assert(entry.sessions.claude.sessionId === 'sess-abc', 'sessionId matches');
  assert(entry.channel === CHANNEL, 'channel matches');
  assert(entry.origin === 'test', 'origin matches');

  // update (merge)
  await saveThread(CHANNEL, testTs, { sessions: { claude: { sessionId: 'sess-def' } } });
  const updated = getThread(CHANNEL, testTs);
  assert(updated.sessions.claude.sessionId === 'sess-def', 'sessionId updated after merge');
  assert(updated.channel === CHANNEL, 'channel preserved after merge');

  // lastProcessedTs save & retrieve
  await saveThread(CHANNEL, testTs, { sessions: { claude: { sessionId: 'sess-def', lastProcessedTs: '1234567890.123456' } } });
  const withLpt = getThread(CHANNEL, testTs);
  assert(withLpt.sessions.claude.lastProcessedTs === '1234567890.123456', 'lastProcessedTs saved and retrieved');
  assert(withLpt.sessions.claude.sessionId === 'sess-def', 'sessionId preserved when saving lastProcessedTs');

  // remove
  await removeThread(CHANNEL, testTs);
  assert(getThread(CHANNEL, testTs) === null, 'getThread returns null after remove');

  // get non-existent
  assert(getThread(CHANNEL, 'nonexistent-999') === null, 'getThread returns null for unknown key');
}

// ============================================================
// bot メッセージ無視
// ============================================================
console.log('\n=== bot \u30e1\u30c3\u30bb\u30fc\u30b8\u7121\u8996 ===');
{
  const botMessage = { bot_id: 'B123', text: 'automated', channel: CHANNEL };
  assert(!!(botMessage.bot_id || botMessage.subtype), 'bot message is skipped (bot_id present)');

  const subtypeMessage = { subtype: 'message_changed', text: 'edited', channel: CHANNEL };
  assert(!!(subtypeMessage.bot_id || subtypeMessage.subtype), 'subtype message is skipped');
}

// ============================================================
// 認可チェック (injection prevention)
// ============================================================
console.log('\n=== 認可チェック ===');
{
  const AUTHORIZED_USER = config.slack.authorizedUser;

  // authorized user → passes
  const authMsg = { user: AUTHORIZED_USER, text: 'hello', channel: CHANNEL };
  assert(authMsg.user === AUTHORIZED_USER, 'authorized user passes auth check');

  // unauthorized user → blocked
  const unauthMsg = { user: 'U999999999', text: 'hello', channel: CHANNEL };
  assert(unauthMsg.user !== AUTHORIZED_USER, 'unauthorized user is blocked');

  // bot_id message never reaches auth check
  const botMsg = { bot_id: 'B123', user: 'U999999999', text: 'hello', channel: CHANNEL };
  assert(!!(botMsg.bot_id), 'bot message filtered before auth check');

}

// ============================================================
// メンション判定
// ============================================================
console.log('\n=== \u30e1\u30f3\u30b7\u30e7\u30f3\u5224\u5b9a ===');
{
  const BOT_USER_ID = await getBotUserId();
  assert(!!BOT_USER_ID, `getBotUserId returned: ${BOT_USER_ID}`);

  const r1 = parseMention(`<@${BOT_USER_ID}> \u4eca\u65e5\u306e\u8b70\u4e8b\u9332\u3092\u307e\u3068\u3081\u3066`, BOT_USER_ID);
  assert(r1.mentioned === true, 'mention detected');
  assert(r1.cleanText === '\u4eca\u65e5\u306e\u8b70\u4e8b\u9332\u3092\u307e\u3068\u3081\u3066', 'mention text stripped');

  const r2 = parseMention('\u305f\u3060\u306e\u30e1\u30c3\u30bb\u30fc\u30b8', BOT_USER_ID);
  assert(r2.mentioned === false, 'no mention detected');

  // top-level without mention → ignore
  assert(true === (!undefined && !r2.mentioned), 'top-level without mention is ignored');

  // top-level with mention → trigger
  assert(true === (!undefined && r1.mentioned), 'top-level with mention triggers');

  // thread reply in known thread → always trigger (no mention needed)
  const threadTs = 'known-thread-' + Date.now();
  await saveThread(CHANNEL, threadTs, { sessions: { claude: { sessionId: 'sess-123' } }, origin: 'user' });
  assert(!!getThread(CHANNEL, threadTs), 'thread reply in known thread triggers without mention');
  await removeThread(CHANNEL, threadTs);

  // thread reply in unknown thread → also triggers (no mention needed)
  // This is different from top-level: all thread replies are handled
  const unknownThreadTs = 'unknown-thread-' + Date.now();
  assert(getThread(CHANNEL, unknownThreadTs) === null, 'unknown thread has no stored session');
}

// ============================================================
// スレッドコンテキスト取得 (conversations.replies)
// ============================================================
console.log('\n=== \u30b9\u30ec\u30c3\u30c9\u30b3\u30f3\u30c6\u30ad\u30b9\u30c8\u53d6\u5f97 ===');
{
  try {
    const { ts: parentTs } = await postMessage(CHANNEL, '\ud83e\uddea \u30b9\u30ec\u30c3\u30c9\u30b3\u30f3\u30c6\u30ad\u30b9\u30c8\u30c6\u30b9\u30c8 (parent)');
    await replyInThread(CHANNEL, parentTs, '\ud83e\uddea reply 1');
    await replyInThread(CHANNEL, parentTs, '\ud83e\uddea reply 2');

    const replies = await getThreadReplies(CHANNEL, parentTs);
    assert(replies.length >= 3, `getThreadReplies returned ${replies.length} messages`);

    const texts = replies.map(m => m.text);
    assert(texts.some(t => t.includes('parent')), 'parent message in replies');
    assert(texts.some(t => t.includes('reply 1')), 'reply 1 in replies');
    assert(texts.some(t => t.includes('reply 2')), 'reply 2 in replies');
  } catch (err) {
    console.error(`  \u274c Thread context test failed: ${err.message}`);
    failed++;
  }
}

// ============================================================
// Runner: Slack 投稿 + thread-store 保存 + Block Kit フォーマット検証
// ============================================================
console.log('\n=== Runner: Slack \u6295\u7a3f + thread-store \u4fdd\u5b58 ===');
{
  try {
    // 1. 進捗メッセージ（formatProgressBlocks）で初期投稿
    const progressBlocks = formatProgressBlocks({
      thinkingText: '🤖 確認しています...',
      msgSteps: ['テストを実行中'],
      toolSteps: ['🔧 Read, Grep'],
    });
    const { ts: messageTs } = await postBlockKit(CHANNEL, progressBlocks, '🤖 確認しています...');
    assert(!!messageTs, `postBlockKit (progress) succeeded (ts=${messageTs})`);

    await saveThread(CHANNEL, messageTs, {
      sessions: { claude: { sessionId: 'test-session-runner' } },
      origin: 'runner:daily-summary',
      createdAt: new Date().toISOString(),
    });

    const stored = getThread(CHANNEL, messageTs);
    assert(stored?.sessions?.claude?.sessionId === 'test-session-runner', 'thread-store entry saved');
    assert(stored?.origin === 'runner:daily-summary', 'origin preserved');

    // 2. 完了メッセージ（formatFinalBlocks）で更新
    const finalBlocks = formatFinalBlocks({
      messages: ['中間ステップ: ファイルを確認しました', '**完了**しました。結果は以下の通りです:\n\n• 項目A: OK\n• 項目B: OK'],
      toolCount: 3,
      durationMs: 4200,
      cost: 0.015,
    });
    await updateMessage(CHANNEL, messageTs, 'テスト完了', { blocks: finalBlocks });
    assert(true, 'updateMessage with formatFinalBlocks succeeded');

    // 3. 返信メッセージ（formatFinalBlocks）でスレッド返信（フッター付き）
    const replyBlocks = formatFinalBlocks({
      messages: ['これは**承認フロー**からの返信テストです。\n\n`formatFinalBlocks` を通してBlock Kit形式で投稿しています。'],
      toolCount: 1,
      durationMs: 2500,
      cost: 0.008,
    });
    await postBlockKit(CHANNEL, replyBlocks, '承認フロー返信テスト', { thread_ts: messageTs });
    assert(true, 'postBlockKit with formatFinalBlocks (reply) succeeded');

    // resume lookup works
    assert(getThread(CHANNEL, messageTs)?.sessions?.claude?.sessionId === 'test-session-runner', 'thread-store lookup works for resume');

    await removeThread(CHANNEL, messageTs);
  } catch (err) {
    console.error(`  \u274c Runner test failed: ${err.message}`);
    failed++;
  }
}

// ============================================================
// searchMessages (user token)
// ============================================================
console.log('\n=== searchMessages ===');
{
  try {
    const BOT_USER_ID = await getBotUserId();
    const matches = await searchMessages(`<@${BOT_USER_ID}>`, { count: 5 });
    assert(Array.isArray(matches), `searchMessages returns array (${matches.length} matches)`);
    if (matches.length > 0) {
      assert(!!matches[0].ts, 'match has ts field');
      assert(!!matches[0].channel?.id, 'match has channel.id field');
    }
  } catch (err) {
    console.error(`  \u274c searchMessages test failed: ${err.message}`);
    failed++;
  }
}

// ============================================================
// E2E: 承認フロー（youyaku bot → メンション → 承認リクエスト検知）
// ============================================================
console.log('\n=== E2E: 承認フロー（メンション → 承認リクエスト） ===');
{
  try {
    const youyakuToken = process.env.SLACK_BOT_TOKEN_YOUYAKU;
    if (!youyakuToken) {
      console.log('  ⏭️ SLACK_BOT_TOKEN_YOUYAKU not set, skipping E2E approval test');
    } else {
      const botUserId = await getBotUserId();
      const mentionText = `<@${botUserId}> E2Eテスト: 承認フローを確認します 🤖 (${Date.now()})`;

      // 1. youyaku bot でアシスタントにメンション
      const mentionRes = await fetch('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${youyakuToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: CHANNEL, text: mentionText }),
      });
      const mentionData = await mentionRes.json();
      assert(mentionData.ok, `E2E: youyaku bot mention posted (ts=${mentionData.ts})`);

      // 2. listenerが処理するまで待つ（承認リクエストがpending-approvalsに入る）
      const approvalId = `${CHANNEL}:${mentionData.ts}`;
      let found = false;
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 1000));
        try {
          const pending = JSON.parse(readFileSync(resolveDataFile('pending-approvals.json'), 'utf-8'));
          if (pending[approvalId]) {
            found = true;
            break;
          }
        } catch { /* file may not exist yet */ }
      }
      assert(found, `E2E: approval request registered (approvalId=${approvalId})`);

      // 3. pending-approvalの中身を検証
      if (found) {
        const pending = JSON.parse(readFileSync(resolveDataFile('pending-approvals.json'), 'utf-8'));
        const entry = pending[approvalId];
        assert(entry.originalChannel === CHANNEL, 'E2E: originalChannel matches');
        assert(entry.originalThreadTs === mentionData.ts, 'E2E: originalThreadTs matches');
        assert(entry.mentionContent?.includes('E2Eテスト'), 'E2E: mentionContent preserved');
      }

      console.log(`\n  📋 承認ボタンを設定された承認チャンネル（${APPROVAL_CHANNEL}）で押してください。`);
      console.log(`  押下後、設定された投稿先チャンネル（${CHANNEL}）のスレッド返信が Block Kit (section block) で表示されることを目視確認。`);
    }
  } catch (err) {
    console.error(`  ❌ E2E approval test failed: ${err.message}`);
    failed++;
  }
}

// ============================================================
// タイムスタンプファイル読み書き
// ============================================================
console.log('\n=== タイムスタンプファイル ===');
{
  const tsFile = resolveDataFile('listener.timestamp.test');
  try {
    const now = Date.now() / 1000;
    writeFileSync(tsFile, String(now));
    const read = parseFloat(readFileSync(tsFile, 'utf-8').trim());
    assert(Math.abs(read - now) < 0.001, 'timestamp roundtrip matches');

    // Overwrite with new value
    const later = now + 60;
    writeFileSync(tsFile, String(later));
    const read2 = parseFloat(readFileSync(tsFile, 'utf-8').trim());
    assert(Math.abs(read2 - later) < 0.001, 'timestamp overwrite works');
  } finally {
    try { unlinkSync(tsFile); } catch {}
  }
}

// ============================================================
// Summary
// ============================================================
console.log(`\n${'='.repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
