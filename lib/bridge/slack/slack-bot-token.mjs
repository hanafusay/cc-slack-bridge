export async function ensureSlackBotToken({ env = process.env } = {}) {
  return env.SLACK_BOT_TOKEN?.trim() || undefined;
}
