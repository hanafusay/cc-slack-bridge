const SLACK_CREDENTIAL_KEYS = [
  'SLACK_BOT_TOKEN',
  'SLACK_APP_TOKEN',
  'SLACK_USER_TOKEN',
];
const ALWAYS_EXCLUDED_KEYS = [
  ...SLACK_CREDENTIAL_KEYS,
  'GITHUB_APP_PRIVATE_KEY',
];
const PRIVATE_KEY_SUFFIX = /(?:^|_)PRIVATE_KEY$/;

/**
 * Agent CLIにはSlack認証情報やprivate keyを渡さない。listenerだけがSlack APIを使う。
 */
export function sanitizeAgentChildEnv(parentEnv = process.env, { restricted = true } = {}) {
  const childEnv = { ...parentEnv };
  for (const key of ALWAYS_EXCLUDED_KEYS) delete childEnv[key];
  for (const key of Object.keys(childEnv)) {
    if (PRIVATE_KEY_SUFFIX.test(key)) delete childEnv[key];
  }
  if (restricted) {
    // launchd の最小 PATH でも、既存 hook の Homebrew Python を使用する。
    childEnv.PATH = `/opt/homebrew/bin:${parentEnv.PATH || '/usr/bin:/bin'}`;
    for (const key of Object.keys(childEnv)) {
      if (/(?:^|_)(?:TOKEN|SECRET|PASSWORD|API_KEY|APP_KEY)(?:_|$)/.test(key)
          || ['BW_SESSION', 'SSH_AUTH_SOCK'].includes(key)) delete childEnv[key];
    }
  }
  return childEnv;
}
