import { canonicalPath, readJson } from '../../src/evidence/files.js';
import { PYTHON } from '../../src/experiment/python.js';
import { runTarget } from '../../src/orchestration/target.js';
import { targetConfigSchema } from '../../src/target/config.js';
import { fixtureSandbox, scripted } from './target-fixture.js';

const [dataDir, configPath] = process.argv.slice(2);
if (!dataDir || !configPath) throw new Error('Data directory and configuration are required');
let started = 0;
await runTarget({
  runId: 'crash',
  dataDir,
  start: { target: 'mini', request: { mode: 'investigate' } },
  test: {
    config: readJson(configPath, targetConfigSchema),
    python: PYTHON,
    sandbox: fixtureSandbox(canonicalPath(dataDir)),
    generator: scripted().generate,
    onStarted: async (experimentId) => {
      if (++started < 2) return;
      process.send?.(experimentId);
      // The parent kills this process while the second experiment is durably marked as running.
      await new Promise<void>(() => {
        setInterval(() => undefined, 1000);
      });
    },
  },
});
