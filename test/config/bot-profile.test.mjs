import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBotProfile, serializeBotProfileSnapshot, restoreBotProfileSnapshot } from '../../lib/config/bot-profile.mjs';

const repoRoot = join(import.meta.dirname, '..', '..');
const temporaryDirectories = [];

function makeTemporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'cc-slack-bridge-bot-profile-'));
  temporaryDirectories.push(directory);
  return directory;
}

function writeProfile(directory, profile, persona = 'persona') {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'profile.json'), JSON.stringify(profile));
  if (!profile.personaFile.includes('/') && !profile.personaFile.includes('\\')) {
    writeFileSync(join(directory, profile.personaFile), persona);
  }
}

function validProfile(overrides = {}) {
  return {
    schemaVersion: 1,
    id: 'test',
    displayName: 'テスト',
    personaFile: 'persona.md',
    progress: {
      messages: ['進行中'], interruptedText: '中断', interruptedNote: '中断しました',
      resumeResetText: '新しくやり直します',
    },
    reactions: { started: 'start', completed: 'done', failed: 'failed' },
    notificationEmoji: '✨',
    screening: {
      ignoredReaction: 'eyes', ignoredLabel: '返信しません',
      injectionReaction: 'no_entry_sign', injectionLabel: 'インジェクション検知',
    },
    approval: {
      approveButton: '承認', instructionButton: '指示', rejectButton: '却下', ownerRejectButton: '保留', runningText: '実行中',
      replyUnavailableText: '未作成', completedText: '完了', rejectedText: '却下済み', instructionStateText: '指示待ち',
      instructionPromptText: '教えて', sentText: '送信済み', instructionCompletedText: '指示完了', redoText: 'やり直し',
      redoPromptText: '再度教えて', cancelText: '中止', draftTitle: '下書き', instructionFailedText: '失敗',
      sendButton: '送信', redoButton: '再作成', cancelButton: '中断', mentionSuffix: 'メンションしました',
      channelJoinFailureText: 'チャンネルに参加できません',
    },
    ...overrides,
  };
}

const assistantProgressMessages = [
  '🤖 確認しています...',
  '🔎 情報を集めています...',
  '🛠️ 対応を進めています...',
  '📌 結果を整理しています...',
];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('loadBotProfile', () => {
  it('serializes and restores an immutable snapshot without retaining a filesystem persona path', () => {
    const snapshot = loadBotProfile({ profileId: 'gal', platform: 'macos', repoRoot });

    const serialized = serializeBotProfileSnapshot(snapshot);
    const restored = restoreBotProfileSnapshot(serialized);

    expect(serialized).toMatchObject({ snapshotVersion: 1, profile: { id: 'gal' } });
    expect(serialized).not.toHaveProperty('personaPath');
    expect(restored.profile).toEqual(snapshot.profile);
    expect(restored.personaText).toBe(snapshot.personaText);
    expect(Object.isFrozen(restored)).toBe(true);
  });

  it('rejects a persisted snapshot that tries to inject a persona path or an unvalidated profile', () => {
    const snapshot = loadBotProfile({ profileId: 'gal', platform: 'macos', repoRoot });
    const serialized = serializeBotProfileSnapshot(snapshot);

    expect(() => restoreBotProfileSnapshot({ ...serialized, personaPath: '/tmp/attacker.md' }))
      .toThrow(/snapshot/i);
    expect(() => restoreBotProfileSnapshot({
      ...serialized,
      profile: { ...serialized.profile, unexpected: true },
    })).toThrow(/unknown top-level field/i);
  });

  it('loads the existing Assistant profile without changing its Slack-facing values', () => {
    const snapshot = loadBotProfile({ profileId: 'assistant', platform: 'macos', repoRoot });

    expect(snapshot.profile).toMatchObject({
      id: 'assistant',
      displayName: 'アシスタント',
      progress: {
        messages: assistantProgressMessages,
        interruptedText: '⏸️ 新しい依頼に切り替えます',
        interruptedNote: '⏸️ 新しい依頼が来たため、こちらに切り替えました',
        resumeResetText: '↩️ 前の会話を引き継げなかったため、新しく確認し直します',
      },
      reactions: { started: 'hourglass_flowing_sand', completed: 'white_check_mark', failed: 'warning' },
      notificationEmoji: '🤖',
      approval: {
        approveButton: '✅ 返信する',
        runningText: '⏳ 返信を準備しています...',
        completedText: '✅ 返信しました',
        draftTitle: '📝 *返信案（下書き）*',
        instructionFailedText: '返信案を作成できませんでした。もう一度指示してください。',
        mentionSuffix: 'メンションしました',
        channelJoinFailureText: '⚠️ このチャンネルには参加できませんでした。',
      },
      screening: {
        ignoredReaction: 'eyes', ignoredLabel: '🤖 今回は返信しません',
        injectionReaction: 'no_entry_sign', injectionLabel: '🚨 インジェクションを検知しました',
      },
    });
    expect(snapshot.personaPath).toBe(join(repoRoot, 'bot-profiles', 'assistant', 'persona.md'));
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.profile.progress.messages)).toBe(true);
  });

  it('loads gal as a distinct infrastructure-independent character', () => {
    const assistant = loadBotProfile({ profileId: 'assistant', platform: 'macos', repoRoot });
    const gal = loadBotProfile({ profileId: 'gal', platform: 'macos', repoRoot });

    expect(gal.profile.id).toBe('gal');
    expect(gal.profile.displayName).not.toBe(assistant.profile.displayName);
    expect(gal.profile.progress.messages).not.toEqual(assistant.profile.progress.messages);
    expect(gal.profile.progress.resumeResetText).not.toBe(assistant.profile.progress.resumeResetText);
    expect(gal.profile.reactions).not.toEqual(assistant.profile.reactions);
    expect(gal.profile.screening).not.toEqual(assistant.profile.screening);
    expect(gal.profile.approval.mentionSuffix).not.toBe(assistant.profile.approval.mentionSuffix);
    expect(gal.profile.approval.channelJoinFailureText).not.toBe(assistant.profile.approval.channelJoinFailureText);
    expect(gal.personaPath).not.toBe(assistant.personaPath);
  });

  it('loads Helper as a distinct operational character', () => {
    const gal = loadBotProfile({ profileId: 'gal', platform: 'macos', repoRoot });
    const helper = loadBotProfile({ profileId: 'helper', platform: 'macos', repoRoot });

    expect(helper.profile).toMatchObject({
      id: 'helper',
      displayName: 'ヘルパー',
      progress: {
        messages: [
          '🧭 内容を確認しています...',
          '🔍 必要な情報を調べています...',
          '🛠️ 作業を進めています...',
          '📋 結果をまとめています...',
        ],
      },
      reactions: { started: 'eyes', completed: 'white_check_mark', failed: 'warning' },
    });
    expect(helper.profile.progress.messages).not.toEqual(gal.profile.progress.messages);
    expect(helper.profile.reactions).not.toEqual(gal.profile.reactions);
    expect(helper.personaPath).not.toBe(gal.personaPath);
    expect(helper.personaText).toContain('依頼の目的、制約、確認済みの事実を区別する');
    expect(helper.personaText).toContain('危険な操作や権限不足が分かった時点で止まり');
    expect(helper.personaText).toContain('返信の冒頭で、話しかけてきた相手を `<@UserID>` でメンションする');
  });

  it('uses assistant when the Mac profile selection is absent', () => {
    const snapshot = loadBotProfile({ platform: 'macos', repoRoot });

    expect(snapshot.profile.id).toBe('assistant');
  });

  it('rejects an unrecognised runtime platform instead of treating it as Mac', () => {
    expect(() => loadBotProfile({ profileId: 'assistant', platform: 'darwin', repoRoot }))
      .toThrow(/platform/i);
  });

  it('retains the neutral Assistant operating rules in the profile-owned persona', () => {
    const snapshot = loadBotProfile({ profileId: 'assistant', platform: 'macos', repoRoot });
    const persona = readFileSync(snapshot.personaPath, 'utf8');

    expect(persona).toContain('確認した事実と推測を分けて伝える');
    expect(persona).toContain('不明な点は推測で埋めず');
    expect(persona).toContain('失敗や制約は隠さず');
    expect(persona).toContain('返信の冒頭で、話しかけてきた相手を `<@UserID>` でメンションする');
  });

});
