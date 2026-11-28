/**
 * config.mjs — schedule-config.json（Slackとのブリッジとエージェント実行の既定値）の一元管理
 *
 */

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { resolveConfigPath } from './runtime-paths.mjs';
import { normalizeWorkspaceConfig } from './workspace-config.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const configPath = resolveConfigPath({ repoRoot: join(__dirname, '..', '..') });

function loadConfig() {
  let raw;
  try {
    raw = readFileSync(configPath, 'utf-8');
  } catch {
    throw new Error(`設定ファイルを読み込めません: ${configPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`設定ファイルが不正です: ${configPath}`);
  }
  return parsed;
}

const config = loadConfig();

// defaults はプロパティアクセスごとにファイルを再読み込みする。
// engine-switcher 等が実行中にファイルを書き換えるため、起動時の静的スナップショットだと
// engine 等がプロセス寿命中ずっと古い値を返す（listener 再起動しない限り反映されない）。
export const defaults = new Proxy({}, {
  get(_, prop) {
    if (typeof prop === 'symbol') return undefined;
    return loadConfig().defaults?.[prop];
  },
});
export const slack = config.slack;
export const AUTHORIZED_USER = config.slack.authorizedUser;
export const OWNER_NAME = config.slack.ownerName || '';
export const APPROVAL_CHANNEL = config.slack.mentionChannel || config.slack.channel;
export const DEFAULT_CHANNEL = config.slack.channel;
// 運用通知（Codex 認証切れ等）の宛先。共有 bot の管理チャンネル #pd_agent_admin を想定する。
// 未設定の環境（Mac の schedule-config.json 等）では従来どおり channel へ流す。
export const ADMIN_CHANNEL = config.slack.adminChannel || config.slack.channel;
// workspace管理の申請フロー（要求11・ADR-017）の有効判定。ADMIN_CHANNEL の channel
// フォールバックを流用すると Mac でも申請フローが有効化されてしまうため、こちらは
// 生の設定値だけを見る（未設定 = null = 申請フロー無効）。
export const ADMIN_REQUEST_CHANNEL = config.slack.adminChannel || null;

/**
 * 一つのjobで固定して使うworkspace routing設定を返す。
 * 呼び出しごとに設定ファイルを読み直すが、返したsnapshot自体は実行途中で変化しない。
 */
export function getWorkspaceRuntimeConfig() {
  return normalizeWorkspaceConfig(loadConfig());
}

// 担当者メンション通知（#bot-mentions への転送）から除外する送信者の Slack User ID 集合。
// 意図: example-bot 等の bot が担当者を毎回メンションする通知を承認フローに乗せると mentions が埋もれるため、
// 指定 User ID からの owner メンションは通知をスキップする（260620 担当者指示）。
export const MENTION_NOTIFY_EXCLUDE = new Set(
  (config.slack.mentionNotifyExclude || []).map(e => e.slackUserId).filter(Boolean)
);
