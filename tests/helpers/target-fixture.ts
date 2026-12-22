import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite, hash, writeJson } from '../../src/evidence/files.js';
import { defaultSandbox, SANDBOX_EXEC, type SandboxPolicy } from '../../src/execution/sandbox.js';
import type { GenerationResult, PromptRequest } from '../../src/integrations/tirion.js';
import { targetConfigSchema, type TargetConfig } from '../../src/target/config.js';

// A tiny local repository with two real test gaps. It stands in for a pinned target in CI.
export const LIMITS = `def clamp(x, lower, upper):
    """Limit x to a range.

    >>> clamp(5, 0, 3)
    3
    """
    if upper < lower:
        raise ValueError('expected upper >= lower')
    return min(max(x, lower), upper)


def both(a, b):
    return a > 0 and b > 0
`;
export const EXISTING = `import pytest
from mini.limits import both, clamp


def test_clamp():
    assert clamp(-1, 0, 2) == 0
    with pytest.raises(ValueError):
        clamp(1, 2, 0)


def test_both():
    assert both(1, 1) is True
    assert both(-1, 1) is False
    assert both(1, -1) is False


@pytest.mark.skip(reason='upstream skip')
def test_skipped():
    assert False
`;
const LICENCE = 'Fixture licence\n';

/** False on Linux and inside another macOS sandbox, which forbids a second one. */
export const sandboxWorks =
  spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;
/** The real profile where it can start; otherwise this bundled fixture runs unconfined. */
export function fixtureSandbox(dataDir: string): SandboxPolicy | null {
  return sandboxWorks ? defaultSandbox(dataDir) : null;
}

/** Commit the fixture and return a configuration pinned to that commit. */
export function targetFixture(root: string, tests = EXISTING, source = LIMITS): TargetConfig {
  const repository = join(root, 'upstream');
  mkdirSync(repository);
  for (const [file, content] of Object.entries({
    LICENSE: LICENCE,
    // Like the real targets. Without it pytest searches parent directories, which are denied.
    'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
    'mini/__init__.py': '',
    'mini/limits.py': source,
    'tests/__init__.py': '',
    'tests/test_limits.py': tests,
  }))
    atomicWrite(join(repository, file), content);
  const git = (...args: string[]): string =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd: repository, encoding: 'utf8' },
    ).trim();
  git('init', '--quiet');
  git('add', '.');
  git('commit', '--quiet', '--no-gpg-sign', '-m', 'Fixture');
  return targetConfigSchema.parse({
    version: 1,
    id: 'mini',
    repository,
    commit: git('rev-parse', 'HEAD'),
    licence: { name: 'Fixture', file: 'LICENSE', sha256: hash(LICENCE) },
    trust: 'Local test fixture',
    package: 'mini',
    importRoot: '.',
    python: '3.12',
    include: ['mini', 'tests', 'pyproject.toml', 'LICENSE'],
    modules: ['mini/limits.py'],
    excludedModules: [],
    tests: ['tests/test_limits.py'],
    doctestModules: true,
    excludedTests: [],
    requirements: ['iniconfig==2.3.1'],
    perTestTimeoutMs: 5000,
    caseTimeoutMs: 30000,
    concurrency: 1,
    concurrencyReason: 'Fixture',
    model: 'claude-plan/claude-opus-5-6',
    maxAttempts: 2,
    maxModelCalls: 4,
    quota: {
      maxCallsPerHour: 100,
      backoffMs: 200,
      maxBackoffMs: 400,
      maxWaitMs: 5000,
      maxRetries: 2,
    },
    investigations: [
      {
        name: 'equal-bounds',
        select: {
          file: 'mini/limits.py',
          function: 'clamp',
          kind: 'comparison',
          sourceLine: 'if upper < lower:',
          original: '<',
          replacement: '<=',
        },
        rule: 'Equal bounds are valid.',
      },
      {
        name: 'negated-bounds',
        select: {
          file: 'mini/limits.py',
          function: 'clamp',
          kind: 'comparison',
          sourceLine: 'if upper < lower:',
          original: '<',
          replacement: '>=',
        },
        rule: 'Valid bounds are accepted.',
      },
    ],
  });
}

export const GOOD_TEST =
  'from mini.limits import clamp\n\n\ndef test_equal_bounds():\n    assert clamp(5, 2, 2) == 2\n';

/** Scripted unit-test replies, one per call. This is never real generation evidence. */
export function scripted(...replies: string[]): {
  prompts: string[];
  generate: (request: PromptRequest) => Promise<GenerationResult>;
} {
  const prompts: string[] = [];
  return {
    prompts,
    generate: ({ directory, prompt }) => {
      const source = replies[prompts.length];
      if (source === undefined) return Promise.reject(new Error('Unexpected generation call'));
      prompts.push(prompt);
      const startedAt = '2026-01-01T00:00:00.000Z';
      writeJson(join(directory, 'generation.started.json'), { startedAt });
      writeJson(join(directory, 'generation.command.json'), {
        command: ['fixture-only'],
        cwd: directory,
        startedAt,
        finishedAt: startedAt,
        durationMs: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        outputLimitExceeded: false,
        spawnError: null,
        stdout: '',
        stderr: '',
      });
      return Promise.resolve({ source, origin: 'test-fixture', usage: {} });
    },
  };
}
