import { beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';

const downloadSlackFile = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/bridge/slack/slack-notify.mjs', () => ({
  downloadSlackFile,
}));

const { extractFiles, slackFileDownloadDirectory } = await import('../../../lib/bridge/conversation/file-extractor.mjs');

describe('extractFiles', () => {
  beforeEach(() => downloadSlackFile.mockReset());

  it('uses a per-user download directory and basename-only file names', async () => {
    downloadSlackFile.mockResolvedValue(undefined);

    const result = await extractFiles([{
      id: 'F123',
      name: '../../evil.png',
      filetype: 'png',
      mimetype: 'image/png',
      url_private_download: 'https://files.example.test/private',
    }]);

    const expectedPath = path.join(slackFileDownloadDirectory(), 'F123_evil.png');
    expect(downloadSlackFile).toHaveBeenCalledWith('https://files.example.test/private', expectedPath);
    expect(result).toContain(expectedPath);
    expect(path.dirname(expectedPath)).not.toBe('/tmp/slack-files');
    expect(path.basename(path.dirname(expectedPath))).toMatch(/^slack-files-/);
  });

  it('falls back to safe file name components when Slack metadata is empty or traversal-only', async () => {
    downloadSlackFile.mockResolvedValue(undefined);

    await extractFiles([{
      id: '../',
      name: '..',
      filetype: 'png',
      mimetype: 'image/png',
      url_private_download: 'https://files.example.test/private',
    }]);

    expect(downloadSlackFile).toHaveBeenCalledWith(
      'https://files.example.test/private',
      path.join(slackFileDownloadDirectory(), 'file_attachment'),
    );
  });
});
