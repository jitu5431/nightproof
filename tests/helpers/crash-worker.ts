import { StateStore } from '../../src/persistence/store.js';
import { runFoundation } from '../../src/orchestration/foundation.js';

const path = process.argv[2];
if (!path) throw new Error('A test database path is required');
const store = new StateStore(path);
try {
  await runFoundation(store, 'run-1', {
    onCheckpoint: async (completed) => {
      if (!completed.includes('analyse')) return;
      process.send?.('analysis-durable');
      // Parent kills us only after the checkpoint's SQLite COMMIT has returned.
      await new Promise<void>(() => {
        setInterval(() => undefined, 1000);
      });
    },
  });
} finally {
  store.close();
}
