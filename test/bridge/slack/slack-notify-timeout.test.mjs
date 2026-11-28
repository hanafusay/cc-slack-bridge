import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
const { postMessage, downloadSlackFile } = await import('../../../lib/bridge/slack/slack-notify.mjs');

describe('Slack HTTP timeout boundary', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    process.env.SLACK_BOT_TOKEN = 'bot-timeout-test';
    process.env.SLACK_USER_TOKEN = 'user-timeout-test';
  });

  afterEach(() => {
    delete process.env.SLACK_BOT_TOKEN;
    delete process.env.SLACK_USER_TOKEN;
  });

  it('Web API requestに中断可能な明示timeoutを付ける', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, ts: '1', channel: 'C1' }),
    });

    await postMessage('C1', 'hello');

    expect(fetchMock).toHaveBeenCalledOnce();
    const [, options] = fetchMock.mock.calls[0];
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it('Slack file downloadにも中断可能な明示timeoutを付ける', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'slack-file-timeout-'));
    fetchMock.mockResolvedValue({ ok: false, status: 403, statusText: 'forbidden' });

    try {
      await expect(downloadSlackFile('https://files.slack.com/private/test', path.join(directory, 'ignored'))).rejects.toThrow('403');

      expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('writes downloaded files in a 0700 directory with 0600 file permissions', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'slack-file-download-'));
    chmodSync(directory, 0o777);
    const destPath = path.join(directory, 'download.png');
    fetchMock.mockResolvedValue({ ok: true, body: Readable.from(['synthetic-image']) });

    try {
      await downloadSlackFile('https://files.slack.com/private/test', destPath);

      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(statSync(destPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(destPath, 'utf8')).toBe('synthetic-image');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
