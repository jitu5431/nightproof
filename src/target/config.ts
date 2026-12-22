import { join } from 'node:path';
import { z } from 'zod';
import { hash, readJson } from '../evidence/files.js';
import { PROJECT_ROOT } from '../experiment/python.js';

const name = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
/** Relative, inside its root and never an option or a parent reference. */
const path = z
  .string()
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/)
  .refine((value) => !value.split('/').includes('..'));
const reason = z.string().min(1);

export const mutationKindSchema = z.enum([
  'comparison',
  'boolean-operand-removal',
  'arithmetic',
  'unary-minus-removal',
  'constant-boundary',
  'boolean-operator',
  'boolean-literal',
  'condition-negation',
  'not-removal',
  'membership',
  'identity',
  'return-negation',
  'return-none',
]);
const investigationSchema = z.object({
  name,
  select: z.object({
    file: path,
    function: z.string().min(1),
    kind: mutationKindSchema,
    /** The exact pinned source line, without indentation. */
    sourceLine: z.string().min(1),
    original: z.string().min(1),
    replacement: z.string(),
  }),
  rule: reason,
});
export type Investigation = z.infer<typeof investigationSchema>;

export const targetConfigSchema = z.strictObject({
  version: z.literal(1),
  id: name,
  repository: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  licence: z.object({
    name: z.string().min(1),
    file: path,
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  trust: reason,
  /** The import package, and the directory of the copy that contains it. */
  package: z.string().regex(/^[a-z_][a-z0-9_]*$/),
  importRoot: z.union([z.literal('.'), path]),
  /** Published name, when it differs from the package. It must never be installed. */
  distribution: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/)
    .optional(),
  python: z.literal('3.12'),
  include: z.array(path).min(1),
  modules: z.array(path).min(1),
  excludedModules: z.array(z.object({ path, reason })),
  tests: z.array(path).min(1),
  /** Also run the doctests of the included modules, as upstream does. */
  doctestModules: z.boolean(),
  excludedTests: z.array(z.object({ id: z.string().min(1), reason })),
  /** Exact pins only. The target itself is never installed. */
  requirements: z.array(z.string().regex(/^[A-Za-z0-9._-]+==[A-Za-z0-9.]+$/)).min(1),
  /** Plugins the target's own test configuration needs; automatic loading stays disabled. */
  pytestPlugins: z.array(z.string().regex(/^[a-z_][a-z0-9_]*$/)).optional(),
  /**
   * Add an empty pytest.ini to each copy, for a target without pytest settings. Otherwise pytest
   * looks for them in parent directories, which the sandbox denies.
   */
  emptyPytestConfig: z.literal(true).optional(),
  perTestTimeoutMs: z.int().min(100).max(300000),
  caseTimeoutMs: z.int().min(1000).max(900000),
  concurrency: z.literal(1),
  /** The resource that sets the concurrency. */
  concurrencyReason: reason,
  /** The only approved Tirion route; there is no fallback. */
  model: z.literal('claude-plan/claude-opus-5-6'),
  maxAttempts: z.int().min(1).max(2),
  /** Per run. Refused calls count too. */
  maxModelCalls: z.int().min(0).max(1000),
  quota: z.object({
    /** Across all runs in the same data directory. */
    maxCallsPerHour: z.int().min(1).max(200),
    /** Used when a refusal states no reset time; doubles up to the maximum. */
    backoffMs: z.int().min(1),
    maxBackoffMs: z.int().min(1),
    /** Longest single wait. Beyond it, survivors stay deferred. */
    maxWaitMs: z.int().min(0),
    maxRetries: z.int().min(0).max(20),
  }),
  investigations: z.array(investigationSchema),
});
export type TargetConfig = z.infer<typeof targetConfigSchema>;

export function loadTargetConfig(id: string): TargetConfig {
  const config = readJson(
    join(PROJECT_ROOT, 'targets', `${name.parse(id)}.json`),
    targetConfigSchema,
  );
  if (config.id !== id || !config.repository.startsWith('https://'))
    throw new Error('Target configuration identity mismatch');
  return config;
}

/** The existing suite every mutant faces. */
export function suiteSelection(config: TargetConfig): string[] {
  return [...config.tests, ...(config.doctestModules ? config.modules : [])];
}

/** Everything that decides which tests run and how; part of every mutant ID. */
export function testConfigurationHash(config: TargetConfig): string {
  return hash(
    JSON.stringify([
      suiteSelection(config),
      config.doctestModules,
      config.excludedTests.map((item) => item.id),
      config.importRoot,
      config.requirements,
      config.perTestTimeoutMs,
      ...(config.pytestPlugins ?? []),
      ...(config.emptyPytestConfig ? ['empty-pytest-config'] : []),
    ]),
  );
}

export function moduleName(config: TargetConfig, file: string): string {
  const local = config.importRoot === '.' ? file : file.slice(config.importRoot.length + 1);
  return local.replace(/\.py$/, '').replaceAll('/', '.');
}
