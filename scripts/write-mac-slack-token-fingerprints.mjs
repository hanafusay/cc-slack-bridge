#!/usr/bin/env node

import '../lib/shared/load-env.mjs';
import { chmodSync, closeSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';

function outputPath(argv) {
  if (argv.length !== 2 || argv[0] !== '--output' || !argv[1]) {
    throw new Error('Usage: write-mac-slack-token-fingerprints.mjs --output PATH');
  }
  return resolve(argv[1]);
}

function fingerprint(value) {
  return createHash('sha256').update(value).digest('hex');
}

const output = outputPath(process.argv.slice(2));
const tokens = [
  ['SLACK_BOT_TOKEN_SHA256', process.env.SLACK_BOT_TOKEN],
  ['SLACK_APP_TOKEN_SHA256', process.env.SLACK_APP_TOKEN],
  ['SLACK_USER_TOKEN_SHA256', process.env.SLACK_USER_TOKEN],
];
if (tokens.some(([, value]) => !value)) throw new Error('Required Slack token is unavailable.');

const temporary = `${output}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
let descriptor;
try {
  descriptor = openSync(temporary, 'wx', 0o600);
  writeFileSync(descriptor, `${tokens.map(([key, value]) => `${key}=${fingerprint(value)}`).join('\n')}\n`, 'utf8');
  closeSync(descriptor);
  descriptor = undefined;
  chmodSync(temporary, 0o600);
  renameSync(temporary, output);
} catch (error) {
  if (descriptor !== undefined) closeSync(descriptor);
  try { unlinkSync(temporary); } catch {}
  throw error;
}

process.stdout.write(`Wrote token fingerprints to ${dirname(output)}.\n`);
