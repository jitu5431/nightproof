import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWrite, readJson, readText, writeJson } from '../evidence/files.js';
import {
  commandResultSchema,
  commandSucceeded,
  runCommand,
  type CommandResult,
} from '../execution/process.js';

export interface GenerationRequest {
  directory: string;
  source: string;
  tests: string;
}
export interface GenerationResult {
  source: string;
  origin: 'tirion' | 'test-fixture';
  usage: Record<string, number>;
}
export type TestGenerator = (request: GenerationRequest) => Promise<GenerationResult>;

export function generationPrompt(source: string, tests: string): string {
  return [
    'Write only Python pytest code for a NEW file named test_generated_boundary.py. No markdown.',
    'Business rule: the documented minimum eligible age is 18, inclusive.',
    'The current suite misses one boundary. Write one missing regression test, not production changes.',
    'Use exactly: from eligibility import is_eligible. Define one undecorated test_ function with no arguments.',
    'Its body must contain one assertion that calls is_eligible with the missing integer boundary and expects True.',
    'An optional docstring is allowed. No other imports, calls, fixtures, marks, skips, xfail or helper code.',
    'Do not use tools, delegate, invoke NightProof, run commands, modify files or call another agent.',
    'SOURCE:',
    source,
    'EXISTING TESTS:',
    tests,
  ].join('\n\n');
}

/** Numeric usage only: no credential-bearing provider configuration or private trace payloads. */
export function usageNumbers(value: unknown, prefix = '', depth = 0): Record<string, number> {
  if (depth > 12 || value === null || typeof value !== 'object') return {};
  const result: Record<string, number> = {};
  for (const [key, item] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (
      typeof item === 'number' &&
      Number.isFinite(item) &&
      /usage|tokens|cost|model_requests/i.test(path)
    )
      result[path] = item;
    else if (item && typeof item === 'object')
      Object.assign(result, usageNumbers(item, path, depth + 1));
  }
  return result;
}

export function parseGeneration(stdout: string): GenerationResult {
  const parsed = z
    .object({
      final_text: z.string().min(1).max(9000),
      outcome: z.object({ status: z.literal('completed') }),
      exit_code: z.literal(0),
      exit_classification: z.literal('success'),
      model_steps: z.literal(1),
      tools: z.object({ calls: z.literal(0) }),
      // Tirion reports both; an answer produced without its protections is refused.
      sandbox_degraded: z.literal(false).optional(),
      approval_bypass: z.literal(false).optional(),
      effective_restrictions: z.object({
        deny_patterns: z.array(z.string()).refine((patterns) => patterns.includes('*')),
        max_model_requests: z.literal(1),
        no_subagents: z.literal(true),
        no_memory_auto_save: z.literal(true),
      }),
    })
    .loose()
    .parse(JSON.parse(stdout) as unknown);
  const text = parsed.final_text.trim();
  const source =
    text.startsWith('```python\n') && text.endsWith('\n```') ? text.slice(10, -4) : text;
  return { source: `${source.trimEnd()}\n`, origin: 'tirion', usage: usageNumbers(parsed) };
}

/**
 * The model answered, but its whole output allowance went on reasoning and no text came back.
 * The call is spent, so it counts as a failed attempt rather than as an infrastructure failure.
 */
export function exhaustedOutput(receipt: CommandResult): boolean {
  if (commandSucceeded(receipt) || receipt.timedOut || receipt.outputLimitExceeded) return false;
  try {
    return z
      .object({
        exit_classification: z.literal('incomplete'),
        stop_reason: z.literal('max_tokens'),
        tools: z.object({ calls: z.literal(0) }),
      })
      .safeParse(JSON.parse(receipt.stdout)).success;
  } catch {
    return false;
  }
}

export const STORAGE_FAILURE = 'tool error: could not open storage-admission lock ';

/** One explicit recovery, only for the observed storage failure before any model step. */
export function recoverStoragePreflight(directory: string): void {
  const receiptPath = join(directory, 'generation.command.json');
  const archived = join(directory, 'generation.preflight-failure.json');
  if (existsSync(archived)) throw new Error('Storage preflight recovery was already attempted');
  const receipt = readJson(receiptPath, commandResultSchema);
  const proof = z
    .object({
      model_steps: z.literal(0),
      exit_classification: z.literal('failure'),
      outcome: z.object({ status: z.literal('failed') }),
      error: z.string(),
    })
    .parse(JSON.parse(receipt.stdout) as unknown);
  if (
    commandSucceeded(receipt) ||
    receipt.timedOut ||
    receipt.outputLimitExceeded ||
    !proof.error.startsWith(STORAGE_FAILURE)
  ) {
    throw new Error('No proven pre-dispatch storage failure; refusing another inference attempt');
  }
  renameSync(receiptPath, archived);
  renameSync(
    join(directory, 'generation.started.json'),
    join(directory, 'generation.preflight-started.json'),
  );
}

export interface PromptRequest {
  directory: string;
  prompt: string;
  maxOutputTokens: number;
}
export type PromptGenerator = (request: PromptRequest) => Promise<GenerationResult>;

/** A configured Tirion provider profile and base model, as `<profile>/<model>`. */
export function modelRoute(route: string | undefined): string[] {
  if (route === undefined) return [];
  const [, profile, model] = /^([a-z0-9][\w-]*)\/([a-z0-9][\w.-]*)$/i.exec(route) ?? [];
  if (!profile || !model) throw new Error('The model must be <provider-profile>/<base-model>');
  return ['--build-provider-profile', profile, '--build-base-model', model];
}

/** Exactly one bounded inference attempt per directory; no automatic quota/auth retries. */
export function tirionPrompt(
  execute: typeof runCommand = runCommand,
  route?: string,
): PromptGenerator {
  const routeArguments = modelRoute(route);
  return async ({ directory, prompt, maxOutputTokens }) => {
    if (process.env['NIGHTPROOF_GENERATION_CHILD'] === '1')
      throw new Error('Recursive NightProof generation is forbidden');
    const promptPath = join(directory, 'generation.prompt.txt');
    const receiptPath = join(directory, 'generation.command.json');
    const startedPath = join(directory, 'generation.started.json');
    if (existsSync(promptPath) && readText(promptPath) !== prompt)
      throw new Error('Generation input changed');
    atomicWrite(promptPath, prompt);
    if (!existsSync(receiptPath)) {
      if (existsSync(startedPath))
        throw new Error('Generation outcome is uncertain; refusing a duplicate model call');
      const cwd = join(directory, 'writer');
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      writeJson(startedPath, { startedAt: new Date().toISOString(), attemptsAllowed: 1 });
      // The trusted Tirion process uses its configured auth store itself. Test children never get this HOME.
      const env: NodeJS.ProcessEnv = {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        HOME: homedir(),
        // A Claude plan's sign-in is looked up in the macOS keychain by account name.
        USER: userInfo().username,
        TMPDIR: cwd,
        NIGHTPROOF_GENERATION_CHILD: '1',
        DO_NOT_TRACK: '1',
      };
      if (process.env['TIRION_HOME']) env['TIRION_HOME'] = process.env['TIRION_HOME'];
      const command = await execute({
        command: 'tirion',
        args: [
          '--prompt',
          '-',
          '--format',
          'result-json',
          '--mode',
          'ask',
          '--access',
          'manual',
          '--prompt-permission-mode',
          'fail-on-ask',
          '--deny-tool',
          '*',
          '--no-subagents',
          '--no-memory-auto-save',
          '--max-model-requests',
          '1',
          '--max-output-tokens',
          String(maxOutputTokens),
          '--reasoning-effort',
          'low',
          '--timeout',
          '90',
          '--ephemeral',
          '--quiet',
          ...routeArguments,
        ],
        cwd,
        env,
        timeoutMs: 100000,
        input: prompt,
      });
      writeJson(receiptPath, command);
    }
    const receipt = readJson(receiptPath, commandResultSchema);
    if (!commandSucceeded(receipt))
      throw new Error(
        `Tirion generation blocked: exit=${String(receipt.exitCode)}, timeout=${String(receipt.timedOut)}; see generation.command.json`,
      );
    return parseGeneration(receipt.stdout);
  };
}
export function tirionGenerator(execute: typeof runCommand = runCommand): TestGenerator {
  const generate = tirionPrompt(execute);
  return ({ directory, source, tests }) =>
    generate({ directory, prompt: generationPrompt(source, tests), maxOutputTokens: 1500 });
}
export const generateWithTirion = tirionGenerator();
