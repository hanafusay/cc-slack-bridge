import { spawnSync } from 'child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { describe, expect, it } from 'vitest';

const testDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = join(testDirectory, '..', '..');

async function loadFixtureEnvironment({ disableDotenv }) {
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'cc-slack-bridge-load-env-'));
  try {
    await mkdir(join(fixtureRoot, 'lib', 'shared'), { recursive: true });
    const modulePath = join(fixtureRoot, 'lib', 'shared', 'load-env.mjs');
    await copyFile(join(repositoryRoot, 'lib', 'shared', 'load-env.mjs'), modulePath);
    await writeFile(join(fixtureRoot, '.env'), [
      'SLACK_APP_TOKEN=xapp-from-dotenv',
      'SLACK_USER_TOKEN=xoxp-from-dotenv',
    ].join('\n'));

    const environment = { ...process.env };
    delete environment.SLACK_APP_TOKEN;
    delete environment.SLACK_USER_TOKEN;
    if (disableDotenv) {
      environment.CC_SLACK_BRIDGE_DISABLE_DOTENV = '1';
    } else {
      delete environment.CC_SLACK_BRIDGE_DISABLE_DOTENV;
    }

    const result = spawnSync(process.execPath, [
      '--input-type=module',
      '--eval',
      `import ${JSON.stringify(pathToFileURL(modulePath).href)}; process.stdout.write(JSON.stringify({ app: process.env.SLACK_APP_TOKEN ?? null, user: process.env.SLACK_USER_TOKEN ?? null }));`,
    ], {
      cwd: fixtureRoot,
      encoding: 'utf-8',
      env: environment,
    });

    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
}

describe('load-env', () => {


  it('keeps loading dotenv tokens for the normal Mac runtime', async () => {
    const loaded = await loadFixtureEnvironment({ disableDotenv: false });

    expect(loaded).toEqual({ app: 'xapp-from-dotenv', user: 'xoxp-from-dotenv' });
  });

  it('他のツールの設定ファイルを読み込まない', async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), 'cc-slack-bridge-load-env-home-'));
    try {
      await mkdir(join(fixtureRoot, 'lib'));
      await mkdir(join(fixtureRoot, 'home', '.unrelated-tool'), { recursive: true });
      const modulePath = join(fixtureRoot, 'lib', 'load-env.mjs');
      await copyFile(join(repositoryRoot, 'lib', 'shared', 'load-env.mjs'), modulePath);
      await writeFile(join(fixtureRoot, 'home', '.unrelated-tool', '.env'),
        'SAMPLE_SECRET_FOR_TEST=do-not-load\nEMAIL_MONITOR_SELF_ADDRESSES=me@example.jp\n');
      const environment = { ...process.env, HOME: join(fixtureRoot, 'home') };
      delete environment.EMAIL_MONITOR_SELF_ADDRESSES;
      delete environment.SAMPLE_SECRET_FOR_TEST;
      delete environment.CC_SLACK_BRIDGE_DISABLE_DOTENV;

      const result = spawnSync(process.execPath, [
        '--input-type=module',
        '--eval',
        `import ${JSON.stringify(pathToFileURL(modulePath).href)}; process.stdout.write(JSON.stringify({ address: process.env.EMAIL_MONITOR_SELF_ADDRESSES ?? null, secret: process.env.SAMPLE_SECRET_FOR_TEST ?? null }));`,
      ], { cwd: fixtureRoot, encoding: 'utf-8', env: environment });

      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ address: null, secret: null });
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });
});
