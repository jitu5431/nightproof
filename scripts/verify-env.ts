import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { testEnvironment } from '../src/execution/environment.js';

const major = Number(process.versions.node.split('.')[0]);
const minor = Number(process.versions.node.split('.')[1]);
if (major < 22 || (major === 22 && minor < 18)) throw new Error('Node >=22.18 required by Omega');
console.log(`Node ${process.versions.node}; ${process.platform}/${process.arch}`);
const home = mkdtempSync(join(tmpdir(), 'nightproof-verify-'));
try {
  for (const [program, args, required] of [
    ['npm', ['--version'], true],
    ['python3.12', ['--version'], true],
    [resolve('.venv/bin/python'), ['--version'], true],
    [resolve('.venv/bin/python'), ['-m', 'pytest', '--version'], true],
    [resolve('.venv/bin/python'), ['-m', 'coverage', '--version'], true],
    ['git', ['--version'], true],
    ['gh', ['--version'], false],
    ['docker', ['--version'], false],
    ['tirion', ['--version'], false],
  ] as const) {
    const result = spawnSync(program, [...args], {
      encoding: 'utf8',
      timeout: 10000,
      // Only executable lookup is inherited, never credentials or the user's HOME.
      env: { ...testEnvironment(home), PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
    });
    if (result.status !== 0 || result.error) {
      console.log(`${program}: unavailable (${required ? 'required' : 'optional for CI'})`);
      if (required) process.exitCode = 1;
    } else {
      console.log(result.stdout.trim());
      if (
        (program === 'python3.12' || program.endsWith('/bin/python')) &&
        args[0] === '--version' &&
        !result.stdout.startsWith('Python 3.12.')
      )
        process.exitCode = 1;
    }
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
const require = createRequire(import.meta.url);
for (const name of [
  '@future-agi/omega-core',
  '@future-agi/omega-sdk',
  '@future-agi/omega-memory',
]) {
  const entry = require.resolve(name);
  const metadata: unknown = JSON.parse(
    readFileSync(join(dirname(entry), '../package.json'), 'utf8'),
  );
  if (
    !metadata ||
    typeof metadata !== 'object' ||
    !('version' in metadata) ||
    metadata.version !== '1.9.0'
  ) {
    throw new Error('Unexpected Omega version; reverify integration before upgrade');
  }
  console.log(`${name}: ${metadata.version}`);
}
const db = new DatabaseSync(':memory:');
console.log(
  `SQLite ${String(db.prepare('SELECT sqlite_version() AS version').get()?.['version'])}`,
);
db.close();
