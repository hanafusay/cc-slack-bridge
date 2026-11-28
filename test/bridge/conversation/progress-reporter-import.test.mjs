import { expect, it, vi } from 'vitest';

const { start, createStreamReply } = vi.hoisted(() => {
  const start = vi.fn().mockResolvedValue(undefined);
  return { start, createStreamReply: vi.fn().mockResolvedValue({ start }) };
});
vi.mock('../../../lib/bridge/slack/stream-reply.mjs', () => ({ createStreamReply }));
vi.mock('../../../lib/bridge/slack/slack-notify.mjs', () => ({}));
const { createStreamingReporter } = await import('../../../lib/bridge/conversation/progress-reporters.mjs');

it('loads the default streaming implementation without an injected factory', async () => {
  const reporter = await createStreamingReporter({
    channel: 'example-channel', threadTs: '1.1', recipientUserId: 'example-user',
    initialThinking: 'working', botProfile: {}, logger: { warn: vi.fn() },
  });
  expect(createStreamReply).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledWith('working');
  expect(reporter.progressThreadTs).toBe('1.1');
});
