import { describe, expect, it } from 'vitest';
import { resolveAllowlistPath, resolveConfigPath } from '../../lib/config/runtime-paths.mjs';

describe('runtime paths', () => {
  it('uses repository schedule config when no runtime override is set', () => {
    expect(resolveConfigPath({ env: {}, repoRoot: '/repo' }))
      .toBe('/repo/schedule-config.json');
  });


});
