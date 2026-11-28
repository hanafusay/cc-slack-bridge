import '../../shared/load-env.mjs';
import { WebClient } from '@slack/web-api';

const SLACK_FILE_UPLOAD_TIMEOUT_MS = 60_000;
const SLACK_FILE_UPLOAD_RETRY_CONFIG = {
  retries: 2,
  minTimeout: 1_000,
  maxTimeout: 5_000,
  factor: 2,
  randomize: true,
};
const SLACK_FILE_MESSAGE_LOOKUP_DELAYS_MS = [0, 250, 500, 1_000];

export function getBotToken() {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) throw new Error('SLACK_BOT_TOKEN not set (check .env or environment)');
  return token;
}

export function getAppToken() {
  const token = process.env.SLACK_APP_TOKEN;
  if (!token) throw new Error('SLACK_APP_TOKEN not set (check .env or environment)');
  return token;
}

export function getUserToken() {
  const token = process.env.SLACK_USER_TOKEN;
  if (!token) throw new Error('SLACK_USER_TOKEN not set (check .env or environment)');
  return token;
}

function validateFilesUploadV2Response(response, { requestedFileCount }) {
  if (response?.ok !== true || !Array.isArray(response.files) || response.files.length !== 1) {
    throw new Error('Slack file upload response has an unexpected completion count.');
  }

  const uploadedFiles = [];
  for (const completion of response.files) {
    if (completion?.ok !== true || !Array.isArray(completion.files)) {
      throw new Error('Slack file upload completion was not successful.');
    }
    uploadedFiles.push(...completion.files);
  }
  if (uploadedFiles.length !== requestedFileCount) {
    throw new Error('Slack file upload response has an unexpected uploaded-file count.');
  }

  const fileIds = uploadedFiles.map(file => file?.id);
  if (fileIds.some(id => typeof id !== 'string' || !id.trim())) {
    throw new Error('Slack file upload response contains a file without an ID.');
  }

  return { fileIds };
}

function messageContainsAllFiles(message, uploadedFileIds) {
  if (!Array.isArray(message?.files) || typeof message?.ts !== 'string' || !message.ts.trim()) return false;
  const messageFileIds = new Set(message.files.map(file => file?.id).filter(Boolean));
  return uploadedFileIds.every(fileId => messageFileIds.has(fileId));
}

async function findTopLevelFileMessageTs(web, channel, uploadedFileIds) {
  for (let attempt = 0; attempt < SLACK_FILE_MESSAGE_LOOKUP_DELAYS_MS.length; attempt += 1) {
    const delay = SLACK_FILE_MESSAGE_LOOKUP_DELAYS_MS[attempt];
    if (delay > 0) await new Promise(resolveDelay => setTimeout(resolveDelay, delay));
    const response = await web.conversations.history({ channel, limit: 20 });
    if (response?.ok !== true || !Array.isArray(response.messages)) {
      throw new Error('Slack conversation history response is invalid after file upload.');
    }
    const matches = response.messages.filter(message => messageContainsAllFiles(message, uploadedFileIds));
    if (matches.length === 1) return matches[0].ts.trim();
    if (matches.length > 1) {
      throw new Error('Slack conversation history contains multiple messages for the uploaded files.');
    }
  }
  throw new Error('Slack conversation history did not contain a message for the uploaded files.');
}

/**
 * Upload final-reply attachments in one Slack file-share message.
 *
 * @param {{ channel: string, threadTs?: string, files: Array<{data: Buffer, filename: string, title: string}>, text: string, blocks?: Array, client?: WebClient }} params
 */
export async function uploadFiles({ channel, threadTs, files, text, blocks, client }) {
  const web = client || new WebClient(getBotToken(), {
    timeout: SLACK_FILE_UPLOAD_TIMEOUT_MS,
    retryConfig: SLACK_FILE_UPLOAD_RETRY_CONFIG,
  });
  const hasBlocks = Array.isArray(blocks) && blocks.length > 0;
  const response = await web.filesUploadV2({
    channel_id: channel,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    ...(hasBlocks ? { blocks } : { initial_comment: text }),
    file_uploads: files.map(file => ({
      file: file.data,
      filename: file.filename,
      title: file.title,
    })),
  });
  const delivery = validateFilesUploadV2Response(response, {
    requestedFileCount: files.length,
  });
  if (threadTs) return { ...delivery, threadTs };
  const messageTs = await findTopLevelFileMessageTs(web, channel, delivery.fileIds);
  return { ...delivery, messageTs, threadTs: messageTs };
}

/**
 * Delete a Slack message after its final replacement has been delivered.
 */
export async function deleteMessage(channel, ts, { client } = {}) {
  if (client) return client.chat.delete({ channel, ts });
  return slackAPI('chat.delete', { channel, ts });
}

// Some Slack APIs require GET with query params (POST causes errors).
const GET_METHODS = new Set(['reactions.get', 'conversations.replies', 'conversations.list', 'conversations.history', 'conversations.info', 'users.info', 'search.messages', 'auth.test']);

const MAX_RETRIES = 3;
const SLACK_HTTP_TIMEOUT_MS = 10_000;
const SLACK_FILE_DOWNLOAD_TIMEOUT_MS = 60_000;

async function slackAPI(method, params, _retryCount = 0, { token: overrideToken } = {}) {
  const token = overrideToken || getBotToken();
  let res;
  if (GET_METHODS.has(method)) {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    res = await fetch(`https://slack.com/api/${method}?${qs}`, {
      headers: { 'Authorization': `Bearer ${token}` },
      signal: AbortSignal.timeout(SLACK_HTTP_TIMEOUT_MS),
    });
  } else {
    res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(SLACK_HTTP_TIMEOUT_MS),
    });
  }
  const data = await res.json();
  if (!data.ok) {
    if (data.error === 'ratelimited' && _retryCount < MAX_RETRIES) {
      const retryAfter = parseInt(res.headers.get('Retry-After') || '5', 10);
      await new Promise(r => setTimeout(r, retryAfter * 1000));
      return slackAPI(method, params, _retryCount + 1, { token });
    }
    const err = new Error(`Slack API ${method} failed: ${data.error}`);
    err.code = data.error;
    throw err;
  }
  return data;
}

/**
 * Post a message to Slack
 * @returns {{ ts: string, channel: string }}
 */
export async function postMessage(channel, text, opts = {}) {
  const data = await slackAPI('chat.postMessage', { channel, text, ...opts });
  return { ts: data.ts, channel: data.channel };
}

/**
 * Post an ephemeral message to Slack.
 * @returns {{ messageTs?: string, channel?: string }}
 */
export async function postEphemeral({ channel, user, text, blocks, thread_ts }) {
  const data = await slackAPI('chat.postEphemeral', { channel, user, text, blocks, thread_ts });
  return { messageTs: data.message_ts, channel: data.channel };
}

/**
 * Reply in a thread
 */
export async function replyInThread(channel, threadTs, text) {
  return postMessage(channel, text, { thread_ts: threadTs });
}

/**
 * Update an existing message.
 * Supports both text-only and Block Kit updates.
 * Auto-retries with truncated text on msg_too_long (halves text each attempt).
 *
 * @param {string} channel
 * @param {string} ts
 * @param {string} text - Fallback text (required by Slack API even with blocks)
 * @param {{ blocks?: Array }} [opts] - Optional Block Kit blocks
 */
export async function updateMessage(channel, ts, text, { blocks } = {}) {
  let current = text || '';
  const params = { channel, ts };
  if (blocks) params.blocks = blocks;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await slackAPI('chat.update', { ...params, text: current });
      return;
    } catch (err) {
      if (err.message.includes('msg_too_long') && attempt < 3) {
        const half = Math.floor(current.length / 2);
        current = current.slice(0, half) + '\n\n_(...truncated due to msg_too_long)_';
        continue;
      }
      throw err;
    }
  }
}

/**
 * Post a Block Kit message to Slack.
 * Convenience wrapper around postMessage for structured messages with buttons etc.
 *
 * @param {string} channel
 * @param {Array} blocks - Block Kit blocks array
 * @param {string} [text=''] - Fallback text for notifications
 * @param {Object} [opts={}] - Additional options (thread_ts etc.)
 * @returns {{ ts: string, channel: string }}
 */
export async function postBlockKit(channel, blocks, text = '', opts = {}) {
  return postMessage(channel, text, { blocks, ...opts });
}

/**
 * Fetch all messages in a thread.
 * @param {string} channel
 * @param {string} threadTs
 * @param {Object} [opts]
 * @param {string} [opts.token] - トークン上書き。catchup は User Token を渡す。
 *   意図: Bot Token は mpim:history/im:history を持たないため、グループDM・DM のスレッドは
 *   missing_scope で読めず catchup が永久にスキップしていた。User Token は担当者が見える全会話を
 *   読めるので、取りこぼしが構造的に減る（読むだけなので投稿は従来どおり bot 名義のまま）。
 * @returns {Array<{ user: string, text: string, ts: string, bot_id?: string }>}
 */
export async function getThreadReplies(channel, threadTs, { token, allPages = false } = {}) {
  const call = async (tok) => {
    const messages = [];
    const seen = new Set();
    let cursor;
    do {
      const result = await slackAPI('conversations.replies', { channel, ts: threadTs, limit: 100, ...(cursor ? { cursor } : {}) }, 0, tok ? { token: tok } : {});
      messages.push(...(result.messages || []));
      if (!allPages) break;
      cursor = result.response_metadata?.next_cursor?.trim();
      if (result.has_more && !cursor) throw new Error('Thread reply pagination has_more without cursor');
      if (cursor && seen.has(cursor)) throw new Error('Thread reply pagination repeated cursor');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return { messages };
  };
  // 明示トークン指定時はそれをそのまま使う。
  if (token) {
    return (await call(token)).messages || [];
  }
  // 未指定時: Bot Token で読み、mpim/im の missing_scope のときだけ User Token にフォールバック。
  // 意図: catchup・prompt-builder(buildThreadContext) など全呼び出し元でグループDM/DMのスレッドを
  // 取りこぼさないようにする（Bot Token は mpim:history/im:history を持たない）。
  // not_in_channel（公開chでbot未参加）等は missing_scope ではないのでフォールバックせず投げ、
  // 呼び出し側の分岐（botNotInChannel 判定など）を温存する。
  try {
    return (await call()).messages || [];
  } catch (err) {
    if (err?.code === 'missing_scope') {
      return (await call(getUserToken())).messages || [];
    }
    throw err;
  }
}

/**
 * Get bot's own user ID (cached).
 * @returns {Promise<string>}
 */
let cachedBotUserId = null;
export async function getBotUserId() {
  if (!cachedBotUserId) {
    const data = await slackAPI('auth.test', {});
    cachedBotUserId = data.user_id;
  }
  return cachedBotUserId;
}

/**
 * Get bot's own bot_id (cached).
 * bot メッセージの message.bot_id と比較するために使用。
 * message.user が未設定の bot メッセージでも自分自身を判定できる。
 * @returns {Promise<string>}
 */
let cachedBotId = null;
export async function getBotId() {
  if (!cachedBotId) {
    const data = await slackAPI('auth.test', {});
    cachedBotId = data.bot_id;
  }
  return cachedBotId;
}

/**
 * Get the workspace team ID (cached).
 * chat.startStream はチャンネルへストリームするとき recipient_team_id を要求するため必要。
 * @returns {Promise<string>}
 */
let cachedTeamId = null;
export async function getTeamId() {
  if (!cachedTeamId) {
    const data = await slackAPI('auth.test', {});
    cachedTeamId = data.team_id;
  }
  return cachedTeamId;
}

/**
 * Get channels the bot has joined.
 * @returns {Promise<Array<{ id: string, name: string, is_member: boolean }>>}
 */
export async function getChannels() {
  const channels = [];
  let cursor;
  do {
    const data = await slackAPI('conversations.list', {
      exclude_archived: true,
      types: 'public_channel,private_channel',
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });
    channels.push(...(data.channels || []));
    cursor = data.response_metadata?.next_cursor;
  } while (cursor);
  return channels.filter(c => c.is_member);
}

/**
 * Get recent messages in a channel since `oldest` (epoch seconds).
 * @returns {Promise<Array>}
 */
export async function getChannelHistory(channel, oldest) {
  const data = await slackAPI('conversations.history', {
    channel,
    oldest: String(oldest),
    limit: 100,
  });
  return data.messages || [];
}

/**
 * Search messages using User Token (search.messages requires user token).
 * @param {string} query - Slack search query (e.g. "<@U123>")
 * @param {{ count?: number }} opts
 * @returns {Promise<Array<{ ts: string, channel: { id: string, name: string }, text: string, user: string }>>}
 */
export async function searchMessages(query, { count = 50 } = {}) {
  const data = await slackAPI('search.messages', {
    query,
    sort: 'timestamp',
    sort_dir: 'desc',
    count,
  }, 0, { token: getUserToken() });
  return data.messages?.matches || [];
}

/**
 * Get channel name by channel ID (cached).
 * @returns {Promise<string>}
 */
const channelNameCache = new Map();
export async function getChannelName(channelId) {
  if (channelNameCache.has(channelId)) return channelNameCache.get(channelId);
  try {
    const data = await slackAPI('conversations.info', { channel: channelId });
    const name = data.channel?.name || channelId;
    channelNameCache.set(channelId, name);
    return name;
  } catch {
    return channelId;
  }
}

/**
 * Get user display name by user ID (cached).
 * @returns {Promise<string>}
 */
const userNameCache = new Map();

/**
 * Download a Slack file.
 * Bot Token (files:read scope) を優先し、失敗時は User Token にフォールバック。
 * @param {string} urlPrivateDownload - file.url_private_download from Slack API
 * @param {string} destPath - local file path to save to
 * @returns {Promise<void>}
 */
export async function downloadSlackFile(urlPrivateDownload, destPath) {
  const { chmodSync, mkdirSync, createWriteStream, lstatSync } = await import('fs');
  const { dirname } = await import('path');
  const { pipeline } = await import('stream/promises');

  const directory = dirname(destPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const directoryStat = lstatSync(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error('Slack file download directory is not a real directory');
  }
  if (typeof process.getuid === 'function' && directoryStat.uid !== process.getuid()) {
    throw new Error('Slack file download directory is not owned by the current user');
  }
  chmodSync(directory, 0o700);

  // 1st: Bot Token
  let res = await fetch(urlPrivateDownload, {
    headers: { 'Authorization': `Bearer ${getBotToken()}` },
    redirect: 'follow',
    signal: AbortSignal.timeout(SLACK_FILE_DOWNLOAD_TIMEOUT_MS),
  });

  // 2nd: User Token fallback
  if (!res.ok && process.env.SLACK_USER_TOKEN) {
    res = await fetch(urlPrivateDownload, {
      headers: { 'Authorization': `Bearer ${process.env.SLACK_USER_TOKEN}` },
      redirect: 'follow',
      signal: AbortSignal.timeout(SLACK_FILE_DOWNLOAD_TIMEOUT_MS),
    });
  }

  if (!res.ok) {
    throw new Error(`Failed to download Slack file: ${res.status} ${res.statusText}`);
  }

  const fileStream = createWriteStream(destPath, { mode: 0o600 });
  await pipeline(res.body, fileStream);
  chmodSync(destPath, 0o600);
}

/**
 * Fetch a single message by channel + ts.
 * thread_ts がある場合は conversations.replies を使い、ない場合は conversations.history を使う。
 * @param {string} channel - Channel ID
 * @param {string} ts - Message timestamp
 * @param {string} [threadTs] - Parent thread timestamp (if the message is a reply)
 * @returns {Promise<Object|null>} The message object, or null if not found
 */
export async function fetchMessage(channel, ts, threadTs) {
  try {
    if (threadTs) {
      const data = await slackAPI('conversations.replies', { channel, ts: threadTs, limit: 200 });
      return (data.messages || []).find(m => m.ts === ts) || null;
    }
    const data = await slackAPI('conversations.history', { channel, latest: ts, oldest: ts, inclusive: true, limit: 1 });
    return (data.messages || [])[0] || null;
  } catch {
    return null;
  }
}

/**
 * Botをパブリックチャンネルに参加させる。
 * 承認フローでpost失敗時のみ使用（AUTHORIZED_USERの承認がトリガー）。
 * Private channelではmethod_not_supported_for_channel_typeで失敗する。
 */
export async function joinPublicChannel(channelId) {
  return slackAPI('conversations.join', { channel: channelId });
}

export async function addReaction(channel, timestamp, name) {
  return slackAPI('reactions.add', { channel, timestamp, name });
}

export async function removeReaction(channel, timestamp, name) {
  return slackAPI('reactions.remove', { channel, timestamp, name });
}

export async function getUserName(userId) {
  if (userNameCache.has(userId)) return userNameCache.get(userId);
  try {
    const data = await slackAPI('users.info', { user: userId });
    const name = data.user?.profile?.display_name || data.user?.real_name || userId;
    userNameCache.set(userId, name);
    return name;
  } catch {
    return userId;
  }
}
