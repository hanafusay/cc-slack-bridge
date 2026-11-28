import { describe, expect, it } from 'vitest';
import { prepareMacCredentials } from '../../lib/agent/mac-agent-credentials.mjs';

describe('prepareMacCredentials', () => {
  it('returns only explicitly scoped credentials already present in the parent environment', async () => {
    const envName = 'CCSB_TEST_CREDENTIAL';
    process.env[envName] = 'secret-value';
    await expect(prepareMacCredentials({ credentialHosts: { [envName]: ['secure.example.test'] } }))
      .resolves.toEqual({ [envName]: 'secret-value' });
    delete process.env[envName];
  });

  it('rejects missing values, invalid names, and wildcard hosts', async () => {
    await expect(prepareMacCredentials({ credentialHosts: { MISSING_TEST_CREDENTIAL: ['secure.example.test'] } }))
      .rejects.toThrow('Required masked credential unavailable');
    await expect(prepareMacCredentials({ credentialHosts: { lowercase: ['secure.example.test'] } }))
      .rejects.toThrow('explicit names');
    await expect(prepareMacCredentials({ credentialHosts: { TEST_CREDENTIAL: ['*'] } }))
      .rejects.toThrow('authentication hosts');
  });
});
