#!/usr/bin/env node
import fs from 'fs';
import { homedir } from 'node:os';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * plist に埋め込む node の実行パス。
 *
 * 意図: `process.execPath` はシンボリックリンクを解決するため、Homebrew 環境では
 * `/opt/homebrew/Cellar/node/<バージョン>/bin/node` というバージョン固定パスが埋まる。
 * brew autoupdate（24h間隔で有効）が node を上げた瞬間に旧 Cellar が消え、全ジョブが
 * 起動不能になる。バージョンをまたいで安定する `/opt/homebrew/bin/node` を優先し、
 * 無い環境（nvm 等）でのみ従来どおり process.execPath にフォールバックする。
 */
const STABLE_NODE = '/opt/homebrew/bin/node';
export const nodePath = fs.existsSync(STABLE_NODE) ? STABLE_NODE : process.execPath;

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMainModule) main();

function main() {
  const launchdDir = path.resolve(__dirname, './launchd');
  const repoRoot = path.resolve(__dirname, '..', '..');
  const expectedPlistNames = new Set(['listener', 'keeper']);

  // launchd ディレクトリの既存 plist をスキャンし、cc-slack-bridge が管理しないものを削除する。
  // the external job scheduler 移行後に残る scheduler / viewer / pipeline-health もここで repo 側から消える。
  const existingFiles = fs.readdirSync(launchdDir).filter(f => f.endsWith('.plist'));
  let deletedCount = 0;
  for (const file of existingFiles) {
    const match = file.match(/^local\.cc-slack-bridge-(.+)\.plist$/);
    if (!match) continue;
    if (expectedPlistNames.has(match[1])) continue;
    fs.unlinkSync(path.join(launchdDir, file));
    console.log(`✗ Deleted: ${file} (retired)`);
    deletedCount++;
  }

  // launchd 常駐ジョブ（listener）
  const listenerPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>local.cc-slack-bridge-listener</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/bin/caffeinate</string>
		<string>-i</string>
		<string>${nodePath}</string>
		<string>${repoRoot}/bin/listener.mjs</string>
	</array>
	<key>KeepAlive</key>
	<true/>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>${homedir()}/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
		<key>HOME</key>
		<string>${homedir()}</string>
		<key>LANG</key>
		<string>ja_JP.UTF-8</string>
		<key>TZ</key>
		<string>Asia/Tokyo</string>
		<key>GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND</key>
		<string>file</string>
	</dict>
	<key>StandardOutPath</key>
	<string>${repoRoot}/logs/launchd-listener.stdout.log</string>
	<key>StandardErrorPath</key>
	<string>${repoRoot}/logs/launchd-listener.stderr.log</string>
	<key>WorkingDirectory</key>
	<string>${repoRoot}</string>
</dict>
</plist>`;

  fs.writeFileSync(path.join(launchdDir, 'local.cc-slack-bridge-listener.plist'), listenerPlist);

  // 外部 watchdog（keeper）
  // 意図: listener が完全停止して launchd KeepAlive が諦めた状態を 1分以内に検知して
  // bootout→bootstrap で復活させる。2026-06-09 の事故を受けて追加。
  const keeperPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>local.cc-slack-bridge-keeper</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/bash</string>
		<string>${repoRoot}/deploy/mac/keeper.sh</string>
	</array>
	<key>StartInterval</key>
	<integer>60</integer>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>${homedir()}/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
		<key>HOME</key>
		<string>${homedir()}</string>
		<key>LANG</key>
		<string>ja_JP.UTF-8</string>
		<key>TZ</key>
		<string>Asia/Tokyo</string>
	</dict>
	<key>StandardOutPath</key>
	<string>${repoRoot}/logs/launchd-keeper.stdout.log</string>
	<key>StandardErrorPath</key>
	<string>${repoRoot}/logs/launchd-keeper.stderr.log</string>
	<key>WorkingDirectory</key>
	<string>${repoRoot}</string>
</dict>
</plist>`;

  fs.writeFileSync(path.join(launchdDir, 'local.cc-slack-bridge-keeper.plist'), keeperPlist);
  console.log(`✓ Generated ${expectedPlistNames.size} plist files in ${launchdDir}${deletedCount > 0 ? ` (deleted ${deletedCount} retired)` : ''}`);
}
