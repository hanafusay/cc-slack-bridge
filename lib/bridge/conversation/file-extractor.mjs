/**
 * file-extractor.mjs — Download Slack-attached files for Claude Code to read.
 *
 * Images and PDFs are saved in a per-user temporary directory with paths returned for prompt inclusion.
 */

import path from 'node:path';
import { tmpdir } from 'node:os';
import { downloadSlackFile } from '../slack/slack-notify.mjs';
import { createLogger } from '../../shared/logger.mjs';

const logger = createLogger('file-extractor');
const SUPPORTED_FILE_TYPES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf']);

export function slackFileDownloadDirectory() {
  const userId = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  return path.join(tmpdir(), `slack-files-${userId}`);
}

function safePathComponent(value, fallback) {
  const base = path.basename(String(value || ''));
  return base && base !== '.' && base !== '..' ? base : fallback;
}

/**
 * Download files attached to a Slack message.
 * @param {Array} files - Slack message files array
 * @returns {Promise<string>} Text block describing downloaded files (for prompt inclusion)
 */
export async function extractFiles(files) {
  if (!files || files.length === 0) return '';

  const downloadedPaths = [];
  for (const file of files) {
    const ext = (file.filetype || '').toLowerCase();
    if (!SUPPORTED_FILE_TYPES.has(ext)) {
      downloadedPaths.push(`[非対応ファイル: ${file.name} (${file.mimetype})]`);
      continue;
    }

    const safeId = safePathComponent(file.id, 'file');
    const safeName = safePathComponent(file.name, 'attachment');
    const destPath = path.join(slackFileDownloadDirectory(), `${safeId}_${safeName}`);
    try {
      await downloadSlackFile(file.url_private_download, destPath);
      downloadedPaths.push(destPath);
      logger.info('Downloaded Slack file', { name: file.name, path: destPath });
    } catch (err) {
      logger.warn('Failed to download Slack file', { name: file.name, error: err.message });
      downloadedPaths.push(`[ダウンロード失敗: ${file.name}]`);
    }
  }

  if (downloadedPaths.length === 0) return '';

  const instruction = downloadedPaths
    .filter(p => p.startsWith('/'))
    .length > 0
    ? '\n（※ 添付ファイルは Read ツールで読み取ってください）'
    : '';

  return `\n\n添付ファイル:\n${downloadedPaths.map(p => `- ${p}`).join('\n')}${instruction}`;
}

export { SUPPORTED_FILE_TYPES };
