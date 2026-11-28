/**
 * lib/config/allowlist.mjs — 許可リスト判定（読み込み専用）
 *
 * 起動時に allowlist.json を読み込んで in-memory に保持する。
 * 編集（追加・削除）は Claude Code（.claude/skills/allowlist/）が独占し、
 * このモジュールは判定 API のみ提供する。
 *
 * 仕様: docs/requirements/10_allowlist.md
 * 設計判断: docs/adr/008_allowlist-architecture.md
 */

import { readFileSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { AUTHORIZED_USER } from './config.mjs';
import { resolveAllowlistPath } from './runtime-paths.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ALLOWLIST_PATH = resolveAllowlistPath({ repoRoot: join(__dirname, '..', '..') });

export function loadAllowlist({ allowlistPath, authorizedUser }) {
  let raw;
  try {
    raw = readFileSync(allowlistPath, 'utf-8');
  } catch {
    throw new Error(`許可リストを読み込めません: ${allowlistPath}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`許可リストが不正です: ${allowlistPath}`);
  }
  if (!data || !Array.isArray(data.users)) {
    throw new Error(`許可リストの users 配列が必須です: ${allowlistPath}`);
  }
  const hasAuthorizedUser = data.users.some(u => u.slackUserId === authorizedUser);
  if (!hasAuthorizedUser) {
    throw new Error(`許可リストには AUTHORIZED_USER (${authorizedUser}) が必要です: ${allowlistPath}`);
  }
  return data.users;
}

// 起動時に1回ロード（fail fast: ファイル不在・パース失敗・AUTHORIZED_USER 欠落で例外）
let allowlist = loadAllowlist({ allowlistPath: ALLOWLIST_PATH, authorizedUser: AUTHORIZED_USER });
let lastMtime = statSync(ALLOWLIST_PATH).mtimeMs;

// ファイル変更時にリロード。パース失敗時は前回の有効なリストを維持する
function reloadIfChanged() {
  try {
    const mtime = statSync(ALLOWLIST_PATH).mtimeMs;
    if (mtime !== lastMtime) {
      allowlist = loadAllowlist({ allowlistPath: ALLOWLIST_PATH, authorizedUser: AUTHORIZED_USER });
      lastMtime = mtime;
    }
  } catch {
    // stat/parse 失敗時は前回のリストを維持
  }
}

/**
 * 指定された Slack User ID が許可リストに含まれるか判定する。
 */
export function isAllowlisted(slackUserId) {
  if (!slackUserId) return false;
  reloadIfChanged();
  return allowlist.some(u => u.slackUserId === slackUserId);
}

/**
 * 許可リストのスナップショットを返す（呼び出し側が変更しても内部状態に影響しない）。
 */
export function getAllowlist() {
  reloadIfChanged();
  return [...allowlist];
}
