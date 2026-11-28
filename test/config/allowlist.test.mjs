import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { loadAllowlist } from '../../lib/config/allowlist.mjs';

import { AUTHORIZED_USER } from '../../lib/config/config.mjs';
const validUsers = [
  { name: '担当者', email: 'owner@example.com', slackUserId: AUTHORIZED_USER },
];

function createAllowlist(contents) {
  const directory = mkdtempSync(join(tmpdir(), 'cc-slack-bridge-allowlist-'));
  const allowlistPath = join(directory, 'allowlist.json');
  writeFileSync(allowlistPath, contents);
  return { allowlistPath, directory };
}

describe('lib/config/allowlist.mjs', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });



  it('throws with the selected path when the authorized owner is missing', () => {
    const { allowlistPath, directory } = createAllowlist(JSON.stringify({
      users: [
        { name: '誰か', email: 'someone@example.com', slackUserId: 'UOTHER' },
      ],
    }));
    try {
      expect(() => loadAllowlist({ allowlistPath, authorizedUser: AUTHORIZED_USER }))
        .toThrow(new RegExp(allowlistPath));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('throws with the selected path for a malformed allowlist file', () => {
    const { allowlistPath, directory } = createAllowlist('{ malformed');
    try {
      expect(() => loadAllowlist({ allowlistPath, authorizedUser: AUTHORIZED_USER }))
        .toThrow(new RegExp(allowlistPath));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('throws when users is missing or null', () => {
    const missingUsers = createAllowlist(JSON.stringify({ foo: 'bar' }));
    const nullUsers = createAllowlist('null');
    try {
      expect(() => loadAllowlist({
        allowlistPath: missingUsers.allowlistPath,
        authorizedUser: AUTHORIZED_USER,
      })).toThrow(/users/);
      expect(() => loadAllowlist({
        allowlistPath: nullUsers.allowlistPath,
        authorizedUser: AUTHORIZED_USER,
      })).toThrow(/users/);
    } finally {
      rmSync(missingUsers.directory, { recursive: true, force: true });
      rmSync(nullUsers.directory, { recursive: true, force: true });
    }
  });

  it('throws with the selected path when the runtime allowlist is absent', () => {
    const { directory } = createAllowlist(JSON.stringify({ users: validUsers }));
    const allowlistPath = join(directory, 'missing.json');
    try {
      expect(() => loadAllowlist({ allowlistPath, authorizedUser: AUTHORIZED_USER }))
        .toThrow(new RegExp(allowlistPath));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('checks the runtime allowlist and returns a separate snapshot', async () => {
    const users = [
      ...validUsers,
      { name: 'テストユーザー', email: 'test@example.com', slackUserId: 'UTEST01' },
    ];
    const { allowlistPath, directory } = createAllowlist(JSON.stringify({ users }));
    vi.stubEnv('CC_SLACK_BRIDGE_ALLOWLIST_PATH', allowlistPath);
    try {
      const { getAllowlist, isAllowlisted } = await import('../../lib/config/allowlist.mjs');
      expect(isAllowlisted(AUTHORIZED_USER)).toBe(true);
      expect(isAllowlisted('UTEST01')).toBe(true);
      expect(isAllowlisted('UNKNOWN')).toBe(false);
      expect(isAllowlisted(undefined)).toBe(false);
      expect(isAllowlisted(null)).toBe(false);
      expect(isAllowlisted('')).toBe(false);

      const snapshot = getAllowlist();
      snapshot.push({ slackUserId: 'INJECTED' });
      expect(getAllowlist()).toEqual(users);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps the last valid list when a later runtime reload is malformed', async () => {
    const { allowlistPath, directory } = createAllowlist(JSON.stringify({ users: validUsers }));
    vi.stubEnv('CC_SLACK_BRIDGE_ALLOWLIST_PATH', allowlistPath);
    try {
      const { getAllowlist, isAllowlisted } = await import('../../lib/config/allowlist.mjs');
      expect(isAllowlisted(AUTHORIZED_USER)).toBe(true);

      writeFileSync(allowlistPath, '{ malformed');
      const later = new Date(Date.now() + 1000);
      utimesSync(allowlistPath, later, later);

      expect(getAllowlist()).toEqual(validUsers);
      expect(isAllowlisted(AUTHORIZED_USER)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
