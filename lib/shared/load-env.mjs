/**
 * Load .env file into process.env (no external dependency).
 * Existing env vars are NOT overwritten.
 * Import this at the top of entry points (bin/listener.mjs)
 * so all modules see the env vars.
 */
import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = join(__dirname, '..', '..', '.env');

function loadEnvFile(filePath, onlyKeys) {
  if (!existsSync(filePath)) return;
  for (const line of readFileSync(filePath, 'utf-8').split('\n')) {
    const match = line.match(/^([^#=]+)=(.*)$/);
    if (match && onlyKeys && !onlyKeys.includes(match[1].trim())) continue;
    if (match && !process.env[match[1].trim()]) {
      // 値の前後を囲むクォートは剥がす（~/.config/*/env は引用符付きで書かれていることがある）
      process.env[match[1].trim()] = match[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  }
}

if (!process.env.CC_SLACK_BRIDGE_DISABLE_DOTENV) {
  loadEnvFile(envPath);

}
