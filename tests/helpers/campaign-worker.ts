import {
  exitCodeOf,
  runAsChild,
  runManually,
  supervise,
  TOKEN_VARIABLE,
} from '../../src/campaign/supervisor.js';
import { fixtureRuntime } from './campaign-fixture.js';

// The same code path as the command line, with the bundled fixture instead of a real target.
const [path, action] = process.argv.slice(2);
if (!path) throw new Error('A fixture file is required');
const runtime = fixtureRuntime(path);
const token = process.env[TOKEN_VARIABLE];
const options = { start: action?.endsWith('start') ?? false, excludeFrom: [] };
try {
  if (action?.startsWith('supervise')) process.exitCode = await supervise(runtime, options);
  else if (token !== undefined) await runAsChild(runtime, token);
  else await runManually(runtime, options);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = exitCodeOf(error);
}
