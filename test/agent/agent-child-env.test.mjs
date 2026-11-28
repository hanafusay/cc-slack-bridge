import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeAgentChildEnv } from '../../lib/agent/agent-child-env.mjs';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('sanitizeAgentChildEnv', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('親環境のSlack tokenを3種類とも除き、無関係な環境変数は保つ', () => {
    vi.stubEnv('UNRELATED_SENTINEL', 'preserved');
    vi.stubEnv('SLACK_BOT_TOKEN', 'bot-sentinel');
    vi.stubEnv('SLACK_APP_TOKEN', 'app-sentinel');
    vi.stubEnv('SLACK_USER_TOKEN', 'user-sentinel');
    const env = sanitizeAgentChildEnv();

    expect(env).toMatchObject({ UNRELATED_SENTINEL: 'preserved' });
    expect(env).not.toHaveProperty('SLACK_BOT_TOKEN');
    expect(env).not.toHaveProperty('SLACK_APP_TOKEN');
    expect(env).not.toHaveProperty('SLACK_USER_TOKEN');
  });







  it('入力オブジェクトを変更しない', () => {
    const parent = { UNRELATED_SENTINEL: 'preserved', SLACK_BOT_TOKEN: 'bot-sentinel' };

    sanitizeAgentChildEnv(parent);

    expect(parent).toEqual({ UNRELATED_SENTINEL: 'preserved', SLACK_BOT_TOKEN: 'bot-sentinel' });
  });


});
