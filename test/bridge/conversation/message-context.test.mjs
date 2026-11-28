import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../lib/bridge/conversation/message-parser.mjs', () => ({
  extractAttachments: vi.fn().mockReturnValue('[attachment]'),
  resolveSlackUrls: vi.fn().mockResolvedValue('[url]'),
}));

vi.mock('../../../lib/bridge/conversation/file-extractor.mjs', () => ({
  extractFiles: vi.fn().mockResolvedValue('[file]'),
}));

const { buildMessageContent } = await import('../../../lib/bridge/conversation/message-context.mjs');
const { extractAttachments } = await import('../../../lib/bridge/conversation/message-parser.mjs');
const { extractFiles } = await import('../../../lib/bridge/conversation/file-extractor.mjs');

describe('buildMessageContent', () => {
  beforeEach(() => vi.clearAllMocks());

  it('全パーツを結合する', async () => {
    const result = await buildMessageContent({
      mentionContent: 'hello',
      originalMessage: { attachments: [{ text: 'att' }], files: [{ name: 'f.pdf' }] },
    });
    expect(result).toBe('hello[attachment][file][url]');
    expect(extractAttachments).toHaveBeenCalledWith([{ text: 'att' }]);
    expect(extractFiles).toHaveBeenCalledWith([{ name: 'f.pdf' }]);
  });

  it('attachments/files が undefined でも動く', async () => {
    const result = await buildMessageContent({
      mentionContent: 'test',
      originalMessage: {},
    });
    expect(result).toBe('test[attachment][file][url]');
  });

  it('mentionContent が空でも動く', async () => {
    const result = await buildMessageContent({
      mentionContent: '',
      originalMessage: { attachments: [], files: [] },
    });
    expect(result).toBe('[attachment][file][url]');
  });
});
