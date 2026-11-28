import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockWebClient } = vi.hoisted(() => ({
  mockWebClient: vi.fn(),
}));

vi.mock('@slack/web-api', () => ({ WebClient: mockWebClient }));

import { deleteMessage, uploadFiles } from '../../../lib/bridge/slack/slack-notify.mjs';

const files = [
  {
    data: Buffer.from('screen bytes'),
    filename: 'screen.png',
    title: 'Screen capture',
    size: 12,
  },
  {
    data: Buffer.from('report bytes'),
    filename: 'report.txt',
    title: 'Run report',
    size: 12,
  },
];

function completedUploadResponse(fileIds) {
  return {
    ok: true,
    files: [{
      ok: true,
      files: fileIds.map(id => ({ id })),
    }],
  };
}

function historyResponse(messages) {
  return {
    ok: true,
    messages,
    has_more: false,
    response_metadata: { next_cursor: '' },
  };
}

describe('Slack file delivery boundary', () => {
  beforeEach(() => {
    mockWebClient.mockReset();
    process.env.SLACK_BOT_TOKEN = 'xoxb-upload-test';
  });

  afterEach(() => {
    delete process.env.SLACK_BOT_TOKEN;
  });

  it('uploads several files with blocks, without an initial_comment that Slack would ignore', async () => {
    const client = {
      filesUploadV2: vi.fn().mockResolvedValue(completedUploadResponse(['F1', 'F2'])),
      conversations: { history: vi.fn() },
    };
    const blocks = [{ type: 'context', elements: [] }];

    const result = await uploadFiles({
      channel: 'C1',
      threadTs: 'T1',
      files,
      text: 'done',
      blocks,
      client,
    });

    expect(client.filesUploadV2).toHaveBeenCalledOnce();
    expect(client.filesUploadV2).toHaveBeenCalledWith({
      channel_id: 'C1',
      thread_ts: 'T1',
      blocks,
      file_uploads: [
        { file: files[0].data, filename: 'screen.png', title: 'Screen capture' },
        { file: files[1].data, filename: 'report.txt', title: 'Run report' },
      ],
    });
    expect(result).toEqual({
      fileIds: ['F1', 'F2'],
      threadTs: 'T1',
    });
    expect(client.conversations.history).not.toHaveBeenCalled();
  });

  it('uses initial_comment only when no final blocks are supplied', async () => {
    const client = { filesUploadV2: vi.fn().mockResolvedValue(completedUploadResponse(['F1'])) };

    await uploadFiles({ channel: 'C1', threadTs: 'T1', files: [files[0]], text: 'plain final text', client });

    expect(client.filesUploadV2).toHaveBeenCalledWith({
      channel_id: 'C1',
      thread_ts: 'T1',
      initial_comment: 'plain final text',
      file_uploads: [{ file: files[0].data, filename: 'screen.png', title: 'Screen capture' }],
    });
  });

  it('looks up a top-level file post by all uploaded IDs when the official completion response has no shares', async () => {
    const client = {
      filesUploadV2: vi.fn().mockResolvedValue(completedUploadResponse(['F1', 'F2'])),
      conversations: {
        history: vi.fn().mockResolvedValue(historyResponse([
          { type: 'message', ts: '1730000000.000300', text: 'done', files: [{ id: 'F1' }, { id: 'F2' }] },
          { type: 'message', ts: '1730000000.000200', text: 'other', files: [{ id: 'OTHER' }] },
        ])),
      },
    };

    const result = await uploadFiles({ channel: 'C1', files, text: 'done', client });

    expect(result).toEqual({
      fileIds: ['F1', 'F2'],
      messageTs: '1730000000.000300',
      threadTs: '1730000000.000300',
    });
    expect(client.conversations.history).toHaveBeenCalledWith({ channel: 'C1', limit: 20 });
  });

  it('fails a top-level upload when bounded history lookup never finds the uploaded file IDs', async () => {
    vi.useFakeTimers();
    const client = {
      filesUploadV2: vi.fn().mockResolvedValue(completedUploadResponse(['F1'])),
      conversations: {
        history: vi.fn().mockResolvedValue(historyResponse([
          { type: 'message', ts: '1730000000.000200', files: [{ id: 'OTHER' }] },
        ])),
      },
    };

    try {
      const outcome = uploadFiles({
        channel: 'C1', files: [files[0]], text: 'done', client,
      }).then(
        result => ({ result }),
        error => ({ error }),
      );
      await vi.runAllTimersAsync();
      const { error, result } = await outcome;
      expect(result).toBeUndefined();
      expect(error?.message).toMatch(/uploaded.*message|message.*uploaded|history/i);
      expect(client.conversations.history).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('constructs the production upload client with bounded timeout and retry options', async () => {
    const productionClient = {
      filesUploadV2: vi.fn().mockResolvedValue(completedUploadResponse(['F1'])),
      conversations: {
        history: vi.fn().mockResolvedValue(historyResponse([
          { type: 'message', ts: '1730000000.000300', files: [{ id: 'F1' }] },
        ])),
      },
    };
    mockWebClient.mockImplementation(function () { return productionClient; });

    await uploadFiles({ channel: 'C1', files: [files[0]], text: 'plain final text' });

    expect(mockWebClient).toHaveBeenCalledWith('xoxb-upload-test', {
      timeout: 60_000,
      retryConfig: {
        retries: 2,
        minTimeout: 1_000,
        maxTimeout: 5_000,
        factor: 2,
        randomize: true,
      },
    });
  });

  it.each([
    ['a missing response', undefined],
    ['a top-level failure', { ok: false, files: [] }],
    ['an empty completion result', { ok: true, files: [] }],
    ['a partial completion result', completedUploadResponse(['F1'])],
    ['a failed completion result', { ok: true, files: [{ ok: false, error: 'file_not_found', files: [] }] }],
    ['an uploaded file without an ID', { ok: true, files: [{ ok: true, files: [{}] }] }],
  ])('rejects %s instead of treating the file share as delivered', async (_label, response) => {
    const client = { filesUploadV2: vi.fn().mockResolvedValue(response) };

    await expect(uploadFiles({
      channel: 'C1',
      threadTs: 'T1',
      files,
      text: 'done',
      client,
    })).rejects.toThrow(/upload.*response|completion|file/i);
  });

  it('deletes a progress message through the Slack chat boundary', async () => {
    const client = { chat: { delete: vi.fn().mockResolvedValue({ ok: true }) } };

    await deleteMessage('C1', 'progress-ts', { client });

    expect(client.chat.delete).toHaveBeenCalledWith({ channel: 'C1', ts: 'progress-ts' });
  });
});
