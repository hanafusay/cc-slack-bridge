import { appendFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { formatJSTIso, formatJSTDate } from './datetime.mjs';
import { resolveLogDir } from '../config/runtime-paths.mjs';

const LOG_DIR = resolveLogDir();

mkdirSync(LOG_DIR, { recursive: true });

function logPath(skillName) {
  return join(LOG_DIR, `${formatJSTDate()}_${skillName}.log`);
}

export function createLogger(skillName) {
  function write(level, message, data) {
    const path = logPath(skillName);
    const line = JSON.stringify({
      ts: formatJSTIso(),
      level,
      skill: skillName,
      message,
      ...(data ? { data } : {}),
    });
    appendFileSync(path, line + '\n');
    if (level === 'error') {
      console.error(`[${level}] ${message}`, data || '');
    } else {
      console.log(`[${level}] ${message}`);
    }
  }

  return {
    info: (msg, data) => write('info', msg, data),
    warn: (msg, data) => write('warn', msg, data),
    error: (msg, data) => write('error', msg, data),
    debug: (msg, data) => {
      if (process.env.DEBUG) write('debug', msg, data);
    },
  };
}
