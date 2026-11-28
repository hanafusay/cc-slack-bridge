import { fileURLToPath } from 'node:url';
import { defineConfig, configDefaults } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    exclude: [...configDefaults.exclude, 'local/**'],
    environment: 'node',
    passWithNoTests: false,
    env: {
      // 開発機のワークツリーには .env（gitignore対象）が常に存在する。
      // fs を vi.mock したテストでは existsSync だけ本物のまま readFileSync が
      // undefined を返し、lib/shared/load-env.mjs の import 時 .split で落ちる（#48）。
      // dotenv 読み込みはテストの対象外なので、全テストで無効化する。
      // load-env 自体の挙動は test/shared/load-env.test.mjs が subprocess で検証
      // しており、この設定の影響を受けない。
      CC_SLACK_BRIDGE_DISABLE_DOTENV: '1',
      CC_SLACK_BRIDGE_CONFIG_PATH: fileURLToPath(new URL('./schedule-config.example.json', import.meta.url)),
      CC_SLACK_BRIDGE_ALLOWLIST_PATH: fileURLToPath(new URL('./allowlist.example.json', import.meta.url)),
      SLACK_WORKSPACE_URL: 'https://example.slack.com',
    },
  },
});
