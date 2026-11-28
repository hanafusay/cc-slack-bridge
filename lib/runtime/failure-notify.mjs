/**
 * Slack投稿リトライとmacOS通知の共通ユーティリティ。
 *
 * 通知経路が1本だけだと、その経路自体の障害で失敗が無音になる。Slack通知を
 * 指数バックオフでリトライし、それでも失敗した場合はmacOS通知へフォールバックする。
 * 実行ログの恒久記録は呼び出し側の責務とする。
 */

import { execFile } from 'child_process';
import { postMessage as defaultPostMessage } from '../bridge/slack/slack-notify.mjs';

const SLACK_MAX_ATTEMPTS = 3;
// バックオフ: 1回目失敗後 1s, 2回目失敗後 2s 待つ（指数）。
const SLACK_BACKOFF_BASE_MS = 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Slack へ指数バックオフでリトライ投稿する。
 * @returns {Promise<{ ok: true } | { ok: false, error: string, attempts: number }>}
 */
export async function postWithRetry(channel, text, {
  postMessage = defaultPostMessage,
  maxAttempts = SLACK_MAX_ATTEMPTS,
  backoffBaseMs = SLACK_BACKOFF_BASE_MS,
  sleepFn = sleep,
} = {}) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await postMessage(channel, text);
      return { ok: true };
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        await sleepFn(backoffBaseMs * 2 ** (attempt - 1));
      }
    }
  }
  return { ok: false, error: lastError?.message || String(lastError), attempts: maxAttempts };
}

/**
 * macOS 通知センターに表示する（失敗しても握りつぶす — フォールバックの最後の砦なので
 * これ自体が落ちてもログ追記は別途行われる）。
 */
export function notifyMacOS(title, message, { execFileFn = execFile } = {}) {
  return new Promise((resolve) => {
    // AppleScript の文字列に渡すため、内部のダブルクォートとバックスラッシュをエスケープ。
    const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const script = `display notification "${esc(message)}" with title "${esc(title)}"`;
    execFileFn('osascript', ['-e', script], (err) => resolve(!err));
  });
}
