import { lstatSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const REACTION_NAME = /^[a-z0-9_+-]{1,100}$/;
const TOP_LEVEL_FIELDS = new Set([
  'schemaVersion', 'id', 'displayName', 'personaFile', 'progress', 'reactions', 'notificationEmoji', 'screening', 'approval',
]);
const APPROVAL_FIELDS = new Set([
  'approveButton', 'instructionButton', 'rejectButton', 'ownerRejectButton', 'runningText', 'replyUnavailableText',
  'completedText', 'rejectedText', 'instructionStateText', 'instructionPromptText', 'sentText',
  'instructionCompletedText', 'redoText', 'redoPromptText', 'cancelText', 'draftTitle', 'instructionFailedText',
  'sendButton', 'redoButton', 'cancelButton', 'mentionSuffix', 'channelJoinFailureText',
]);
const SCREENING_FIELDS = new Set([
  'ignoredReaction', 'ignoredLabel', 'injectionReaction', 'injectionLabel',
]);
const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPOSITORY_ROOT = join(__dirname, '..', '..');

function fail(message) {
  throw new Error(`Invalid bot profile: ${message}`);
}

function characterLength(value) {
  return [...value].length;
}

function requireString(value, field, { min, max, nonBlank = false } = {}) {
  if (typeof value !== 'string') fail(`${field} must be a string`);
  const length = characterLength(value);
  if (min !== undefined && length < min) fail(`${field} must be at least ${min} characters`);
  if (max !== undefined && length > max) fail(`${field} must be at most ${max} characters`);
  if (nonBlank && value.trim().length === 0) fail(`${field} must not be blank`);
}

function requireObject(value, field) {
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    fail(`${field} must be an object`);
  }
}

function requireRegularDirectory(path, field) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    fail(`${field} is missing: ${path}`);
  }
  if (stat.isSymbolicLink()) fail(`${field} must not be a symbolic link: ${path}`);
  if (!stat.isDirectory()) fail(`${field} must be a directory: ${path}`);
}

function requireRegularFile(path, field) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    fail(`${field} is missing: ${path}`);
  }
  if (stat.isSymbolicLink()) fail(`${field} must not be a symbolic link: ${path}`);
  if (!stat.isFile()) fail(`${field} must be a regular file: ${path}`);
}

function validatePersonaFile(personaFile) {
  requireString(personaFile, 'personaFile', { min: 1, max: 255, nonBlank: true });
  if (isAbsolute(personaFile) || personaFile === '.' || personaFile === '..' || personaFile.includes('..') || /[\\/]/.test(personaFile)) {
    fail('personaFile must be a single relative filename');
  }
}

function validateProfile(profile, requestedProfileId) {
  requireObject(profile, 'profile');
  for (const field of Object.keys(profile)) {
    if (!TOP_LEVEL_FIELDS.has(field)) fail(`unknown top-level field: ${field}`);
  }

  if (!Number.isInteger(profile.schemaVersion) || profile.schemaVersion !== 1) {
    fail('schemaVersion must be integer 1');
  }
  requireString(profile.id, 'id', { min: 1, max: 64, nonBlank: true });
  if (!PROFILE_ID.test(profile.id)) fail('id has an invalid format');
  if (profile.id !== requestedProfileId) fail(`id does not match requested profile: ${requestedProfileId}`);
  requireString(profile.displayName, 'displayName', { min: 1, max: 40, nonBlank: true });
  validatePersonaFile(profile.personaFile);

  requireObject(profile.progress, 'progress');
  if (!Array.isArray(profile.progress.messages) || profile.progress.messages.length < 1 || profile.progress.messages.length > 32) {
    fail('progress.messages must contain 1 to 32 entries');
  }
  for (const [index, message] of profile.progress.messages.entries()) {
    requireString(message, `progress.messages[${index}]`, { min: 1, max: 120 });
  }
  requireString(profile.progress.interruptedText, 'progress.interruptedText', { min: 1, max: 200 });
  requireString(profile.progress.interruptedNote, 'progress.interruptedNote', { min: 1, max: 200 });
  requireString(profile.progress.resumeResetText, 'progress.resumeResetText', { min: 1, max: 200 });

  requireObject(profile.reactions, 'reactions');
  for (const reactionName of ['started', 'completed', 'failed']) {
    requireString(profile.reactions[reactionName], `reactions.${reactionName}`, { min: 1, max: 100 });
    if (!REACTION_NAME.test(profile.reactions[reactionName])) {
      fail(`reactions.${reactionName} has an invalid Slack reaction name`);
    }
  }
  requireString(profile.notificationEmoji, 'notificationEmoji', { min: 1, max: 16, nonBlank: true });

  requireObject(profile.screening, 'screening');
  for (const field of SCREENING_FIELDS) {
    requireString(profile.screening[field], `screening.${field}`, { min: 1, max: 200, nonBlank: true });
  }
  for (const field of ['ignoredReaction', 'injectionReaction']) {
    if (!REACTION_NAME.test(profile.screening[field])) {
      fail(`screening.${field} has an invalid Slack reaction name`);
    }
  }

  requireObject(profile.approval, 'approval');
  for (const field of Object.keys(profile.approval)) {
    if (!APPROVAL_FIELDS.has(field)) fail(`unknown approval field: ${field}`);
  }
  for (const field of APPROVAL_FIELDS) {
    requireString(profile.approval[field], `approval.${field}`, { min: 1, max: 200, nonBlank: true });
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Loads one complete, immutable character snapshot for a Slack job.
 * Mac reads a selected repository profile.
 *
 * @param {Object} options
 * @param {string} [options.profileId='assistant']
 * @param {string} [options.platform='macos']
 * @param {string} [options.repoRoot]
 * @param {string} [options.deployedProfileDirectory]
 * @returns {{profile: Readonly<object>, personaPath: string}}
 */
export function loadBotProfile({
  profileId = 'assistant',
  platform = 'macos',
  repoRoot = DEFAULT_REPOSITORY_ROOT,
} = {}) {
  if (typeof profileId !== 'string' || !PROFILE_ID.test(profileId)) fail('requested profile ID has an invalid format');
  if (platform !== 'macos') fail('platform must be macos');
  const profileDirectory = join(repoRoot, 'bot-profiles', profileId);

  requireRegularDirectory(profileDirectory, 'profile directory');
  const profilePath = join(profileDirectory, 'profile.json');
  requireRegularFile(profilePath, 'profile.json');

  let profile;
  try {
    profile = JSON.parse(readFileSync(profilePath, 'utf8'));
  } catch (error) {
    fail(`profile.json must contain valid JSON: ${error.message}`);
  }
  validateProfile(profile, profileId);

  const personaPath = join(profileDirectory, profile.personaFile);
  requireRegularFile(personaPath, 'persona file');
  const personaText = readFileSync(personaPath, 'utf8');
  if (personaText.trim().length === 0) fail('persona file must not be empty');

  return deepFreeze({ profile, personaPath, personaText });
}

function cloneProfile(profile) {
  return JSON.parse(JSON.stringify(profile));
}

function validatePersonaText(personaText, field = 'personaText') {
  requireString(personaText, field, { min: 1, max: 20000, nonBlank: true });
}

/**
 * Creates the JSON-safe form stored with a pending approval.
 * No filesystem path is retained, so a restored approval cannot redirect the agent to an attacker-selected file.
 */
export function serializeBotProfileSnapshot(botProfile) {
  if (!botProfile || typeof botProfile !== 'object') fail('snapshot must be an object');
  const profile = cloneProfile(botProfile.profile);
  validateProfile(profile, profile.id);
  validatePersonaText(botProfile.personaText);
  return {
    snapshotVersion: 1,
    profile,
    personaText: botProfile.personaText,
  };
}

/**
 * Restores and validates a stored profile snapshot before it is used in a delayed approval action.
 */
export function restoreBotProfileSnapshot(snapshot) {
  requireObject(snapshot, 'snapshot');
  const allowedFields = new Set(['snapshotVersion', 'profile', 'personaText']);
  for (const field of Object.keys(snapshot)) {
    if (!allowedFields.has(field)) fail(`snapshot has an unknown field: ${field}`);
  }
  if (!Number.isInteger(snapshot.snapshotVersion) || snapshot.snapshotVersion !== 1) {
    fail('snapshotVersion must be integer 1');
  }
  const profile = cloneProfile(snapshot.profile);
  validateProfile(profile, profile.id);
  validatePersonaText(snapshot.personaText);
  return deepFreeze({ profile, personaText: snapshot.personaText });
}
