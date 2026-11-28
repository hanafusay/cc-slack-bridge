import { createThreadStore } from '../../lib/bridge/conversation/thread-store.mjs';

const [filePath, channel, threadTs, sessionId] = process.argv.slice(2);
const store = createThreadStore({ filePath });
await store.saveThread(channel, threadTs, {
  workspaceId: 'assistant',
  sessions: { claude: { sessionId } },
});
