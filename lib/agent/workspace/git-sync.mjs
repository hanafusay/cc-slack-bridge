// 意図: ADR-019 でエージェントの実行環境から SSH_AUTH_SOCK を外し、通信も許可先に絞った。
// その結果、エージェントは commit まではできても、SSH 認証が必要な remote への pull/push はできない。
// 鍵を持つ親がエージェント実行の前後で取り込みと送信を行う。
//
// 親はサンドボックスの外で鍵を持って git を動かすため、エージェントが書ける作業フォルダの
// 中身を信用しない。.git/config と .git/hooks はサンドボックスで書込み禁止だが、.git を
// ファイル（gitdir の付け替え）やリンクにする、.git/commondir を置く、といった方法で
// 設定の読み先を差し替えられる。親は .git が実ディレクトリで差し替えが無いことを確かめ、
// 外部コマンドを起動し得る設定を -c で無効にしてから git を動かす。
import { execFile as execFileCb } from 'node:child_process';
import { lstat, access } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

const HARDENING = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.sshCommand=ssh',
  '-c', 'protocol.allow=never',
  '-c', 'protocol.ssh.allow=always',
  '-c', 'protocol.file.allow=always',
  '-c', 'commit.gpgSign=false',
  '-c', 'submodule.recurse=false',
];

async function assertTrustedGitDir(cwd) {
  const gitDir = join(cwd, '.git');
  const stat = await lstat(gitDir);
  if (!stat.isDirectory()) throw new Error('.git is not a plain directory');
  const exists = await access(join(gitDir, 'commondir')).then(() => true, () => false);
  if (exists) throw new Error('.git/commondir is present');
}

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', [...HARDENING, ...args], {
    cwd,
    timeout: 120_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
  });
  return stdout.trim();
}

async function hasUpstream(cwd) {
  try {
    await lstat(join(cwd, '.git'));
  } catch {
    return false;
  }
  await assertTrustedGitDir(cwd);
  try {
    await git(cwd, 'rev-parse', '--abbrev-ref', '@{u}');
    return true;
  } catch {
    return false;
  }
}

export async function pullUpstream(cwd) {
  if (!(await hasUpstream(cwd))) return { skipped: 'no upstream' };
  await git(cwd, 'pull', '-q', '--rebase', '--autostash');
  return { pulled: true };
}

export async function pushAheadCommits(cwd) {
  if (!(await hasUpstream(cwd))) return { skipped: 'no upstream' };
  await pullUpstream(cwd);
  const ahead = Number(await git(cwd, 'rev-list', '--count', '@{u}..HEAD'));
  if (ahead > 0) await git(cwd, 'push', '-q');
  return { pushed: ahead };
}
