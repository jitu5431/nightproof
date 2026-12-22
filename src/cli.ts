import { join, resolve } from 'node:path';
import { parseConfig } from './config.js';
import { createLogger } from './logging.js';
import { StateStore } from './persistence/store.js';
import { runFoundation } from './orchestration/foundation.js';

const logger = createLogger();
try {
  const config = parseConfig();
  const log = createLogger({ level: config.logLevel });
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--pause-after-analysis') || args.length > 1) {
    throw new Error('Usage: npm run demo -- [--pause-after-analysis]');
  }
  const store = new StateStore(join(config.dataDir, 'state.sqlite'));
  try {
    const runId = 'foundation-demo-v1';
    if (!store.getRun(runId)) {
      const now = new Date().toISOString();
      store.createRun({
        id: runId,
        mode: 'offline-fixture',
        status: 'pending',
        repository: {
          id: 'eligibility-sample',
          path: resolve('samples/eligibility'),
          revision: 'fixture-v1',
          language: 'python',
          isSample: true,
        },
        createdAt: now,
        updatedAt: now,
      });
    }
    const outcome = await runFoundation(store, runId, {
      pauseAfterAnalysis: args.includes('--pause-after-analysis'),
    });
    log.info('Offline fixture workflow completed; no live AI or mutation verification performed', {
      runId,
      ...outcome,
    });
  } finally {
    store.close();
  }
} catch {
  // Do not expose raw validation errors, checkpoint contents, paths or credentials.
  logger.error(
    'Foundation command failed; check configuration, arguments and local state compatibility',
  );
  process.exitCode = 1;
}
