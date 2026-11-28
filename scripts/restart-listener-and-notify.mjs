#!/usr/bin/env node

/**
 * listener を再起動し、完了後に押した本人へ ephemeral で通知する。
 * 意図: listener 自身の action handler 内で kickstart すると、そのプロセスが途中で終了する。
 * 別プロセスに切り出すことで、再起動完了後の通知まで実行できるようにする。
 */

import '../lib/shared/load-env.mjs';
import { createLogger } from '../lib/shared/logger.mjs';
import { notifyListenerRestart } from '../lib/runtime/restart-listener-notifier.mjs';

const logger = createLogger('restart-listener-and-notify');

function readPayload() {
  const raw = process.argv[2];
  if (!raw) throw new Error('payload is required');
  return JSON.parse(raw);
}

async function main() {
  const payload = readPayload();
  const result = await notifyListenerRestart({ payload, logger });
  if (!result.ok) process.exitCode = 1;
}

await main();
