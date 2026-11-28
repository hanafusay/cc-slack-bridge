import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
const { getThreadReplies } = await import('../../../lib/bridge/slack/slack-notify.mjs');
const page = payload => ({ok:true, json:async () => ({ok:true,...payload})});
describe('thread reply pagination', () => {
  beforeEach(() => {fetchMock.mockReset(); vi.stubEnv('SLACK_BOT_TOKEN','test');});
  afterEach(() => vi.unstubAllEnvs());
  it('collects replies beyond page one when allPages is requested', async () => {
    fetchMock.mockResolvedValueOnce(page({messages:[{ts:'1'}],has_more:true,response_metadata:{next_cursor:'next'}}))
      .mockResolvedValueOnce(page({messages:[{ts:'2'}],has_more:false}));
    expect(await getThreadReplies('CONE','1',{allPages:true})).toEqual([{ts:'1'},{ts:'2'}]);
    expect(new URL(fetchMock.mock.calls[1][0]).searchParams.get('cursor')).toBe('next');
  });
  it('keeps the existing default single-page behavior', async () => {
    fetchMock.mockResolvedValue(page({messages:[{ts:'1'}],has_more:true,response_metadata:{next_cursor:'next'}}));
    expect(await getThreadReplies('CONE','1')).toEqual([{ts:'1'}]); expect(fetchMock).toHaveBeenCalledOnce();
  });
  it('rejects missing/repeated cursors rather than silently truncating or looping', async () => {
    fetchMock.mockResolvedValueOnce(page({messages:[],has_more:true}));
    await expect(getThreadReplies('CONE','1',{allPages:true})).rejects.toThrow('without cursor');
    fetchMock.mockResolvedValue(page({messages:[],has_more:true,response_metadata:{next_cursor:'same'}}));
    await expect(getThreadReplies('CONE','1',{allPages:true})).rejects.toThrow('repeated cursor');
  });
});
