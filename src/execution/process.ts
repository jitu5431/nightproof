import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { createLogger } from '../logging.js';

export const commandResultSchema = z.object({
  command: z.array(z.string()),
  cwd: z.string(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  durationMs: z.number().nonnegative(),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  timedOut: z.boolean(),
  outputLimitExceeded: z.boolean(),
  spawnError: z.string().nullable(),
  stdout: z.string(),
  stderr: z.string(),
});
export type CommandResult = z.infer<typeof commandResultSchema>;

/** Reuse the foundation logger's redaction policy for persisted subprocess text. */
export function sanitizeText(text: string): string {
  let sanitized = '[unavailable]';
  createLogger({
    sink: (line) => {
      const entry = z.object({ message: z.string() }).parse(JSON.parse(line) as unknown);
      sanitized = entry.message;
    },
  }).info(text);
  return sanitized;
}

export interface CommandOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  input?: string;
  maxOutputBytes?: number;
}

/** Told about every process this one starts, so that a campaign can record what it owns. */
export interface SpawnObserver {
  started: (pid: number, command: readonly string[]) => void;
  ended: (pid: number) => void;
}
let observer: SpawnObserver | null = null;
export function observeSpawns(next: SpawnObserver | null): void {
  observer = next;
}

/** No shell; bounded combined output, deadline and process-group termination. */
export async function runCommand(options: CommandOptions): Promise<CommandResult> {
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0)
    throw new Error('Invalid command timeout');
  const maxBytes = options.maxOutputBytes ?? 512 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid output bound');
  const startedAt = new Date().toISOString();
  const started = performance.now();
  return new Promise((resolveResult) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const { pid } = child;
    if (pid !== undefined) observer?.started(pid, [options.command, ...options.args]);
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let timedOut = false;
    let outputLimitExceeded = false;
    let spawnError: string | null = null;
    const kill = (): void => {
      if (child.pid === undefined) return;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* The process may already have exited. */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    const collect = (chunk: Buffer, destination: 'stdout' | 'stderr'): void => {
      const remaining = Math.max(0, maxBytes - bytes);
      const text = chunk.subarray(0, remaining).toString('utf8');
      if (destination === 'stdout') stdout += text;
      else stderr += text;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        outputLimitExceeded = true;
        kill();
      }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      collect(chunk, 'stdout');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      collect(chunk, 'stderr');
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      spawnError = error.code ?? 'SPAWN_ERROR';
    });
    child.stdin.on('error', () => {
      /* EPIPE is reflected in the child's exit result. */
    });
    child.stdin.end(options.input ?? '');
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      if (pid !== undefined) observer?.ended(pid);
      resolveResult({
        command: [options.command, ...options.args],
        cwd: options.cwd,
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: performance.now() - started,
        exitCode,
        signal,
        timedOut,
        outputLimitExceeded,
        spawnError,
        stdout: sanitizeText(stdout),
        stderr: sanitizeText(stderr),
      });
    });
  });
}

export function commandSucceeded(result: CommandResult): boolean {
  return (
    result.exitCode === 0 &&
    result.signal === null &&
    !result.timedOut &&
    !result.outputLimitExceeded &&
    result.spawnError === null
  );
}
