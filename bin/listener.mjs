#!/usr/bin/env node

/**
 * bin/listener.mjs — Slack <-> Claude Code bridge (Socket Mode)
 *
 * Bolt App初期化 + ハンドラ登録 + 起動。
 * ルーティングロジックは handlers/ に分離。
 */

import '../lib/runtime/dns-fallback.mjs';
import '../lib/shared/load-env.mjs';
import { App } from '@slack/bolt';
import { getBotToken, getAppToken } from '../lib/bridge/slack/slack-notify.mjs';
import { ensureSingleInstance } from '../lib/runtime/process-manager.mjs';
import { startApprovalCleanup } from '../lib/bridge/approval/approval-store.mjs';
import { directReceiptStore } from '../lib/bridge/conversation/direct-receipt-store.mjs';
import { createLogger } from '../lib/shared/logger.mjs';
import { registerMessageHandler } from '../lib/bridge/conversation/message-handler.mjs';
import { buildMessageContent } from '../lib/bridge/conversation/message-context.mjs';
import { buildFullPrompt } from '../lib/bridge/conversation/prompt-builder.mjs';
import { executeInThread, engineExecutionOptions } from '../lib/bridge/conversation/executor.mjs';
import { executeAndReply } from '../lib/bridge/conversation/execute-and-reply.mjs';
import { registerApprovalActions } from '../lib/bridge/approval/approval-actions.mjs';
import { registerDraftCreateAction } from '../lib/bridge/approval/draft-create.mjs';
import { registerResumeRevealAction } from '../lib/bridge/conversation/resume-reveal.mjs';
import { catchupMissedMentions, startPeriodicCatchup } from '../lib/bridge/conversation/catchup.mjs';
import { startWatchdog, withTimeout } from '../lib/runtime/watchdog.mjs';
import { attemptDnsRecovery } from '../lib/runtime/dns-recovery.mjs';

// Bolt の Socket Mode 再接続時に内部で exit/SIGTERM リスナーが蓄積し
// MaxListenersExceededWarning が出る。実害はないが警告を抑制する。
process.setMaxListeners(20);

const logger = createLogger('listener');

// グローバル例外ハンドラ — unhandled rejection/exception をログして exit(1)
// launchd KeepAlive + ThrottleInterval が再起動を保証するため exit が正解
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', { reason: String(reason) });
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception', { error: err.message, stack: err.stack });
  process.exit(1);
});

const app = new App({
  token: getBotToken(),
  appToken: getAppToken(),
  socketMode: true,
});

// ハンドラ登録
registerMessageHandler(app);
registerApprovalActions(app, { buildMessageContent, buildFullPrompt, executeInThread });
registerDraftCreateAction(app, { executeAndReply, engineExecutionOptions });
registerResumeRevealAction(app);
startApprovalCleanup();

// app.start() はネットワークが無応答型で死んでいると永久に pending になる
// （@slack/web-api のデフォルト timeout=0、watchdog は start 成功後にしか動かない）。
// 60秒で見切って exit(1) し、launchd KeepAlive の再起動ループに任せる。
// ネットワーク復帰後の最初の試行で成功する。
const START_TIMEOUT_MS = 60 * 1000;

// 起動
(async () => {
  ensureSingleInstance(logger);
  try {
    await withTimeout(app.start(), START_TIMEOUT_MS, 'app.start()');
  } catch (err) {
    logger.error('app.start() failed or timed out — exiting for launchd restart', { error: String(err) });
    process.exit(1);
  }
  logger.info('Listener started (Socket Mode)');
  console.log('\u26a1 Listener running (Socket Mode). Ctrl+C to stop.');
  startWatchdog(app, { attemptDnsRecoveryFn: attemptDnsRecovery });
  directReceiptStore.cleanupOrphanedProcessing(logger);
  try {
    await catchupMissedMentions();
  } catch (err) {
    logger.error('Catchup failed', { error: err.message, stack: err.stack });
  }
  startPeriodicCatchup(app);
})();
