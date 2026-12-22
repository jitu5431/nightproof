import { resolve } from 'node:path';
import type { LogLevel } from './logging.js';

export interface Config {
  dataDir: string;
  workers: 1;
  logLevel: LogLevel;
  experimentTimeoutMs: number;
}

/** Reads only the supplied environment; no dotenv files are loaded. */
export function parseConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const invalid = (key: string): never => {
    throw new Error(`Invalid configuration: ${key}`);
  };
  const dataDir = env.NIGHTPROOF_DATA_DIR ?? '.nightproof';
  if (dataDir.trim() === '' || dataDir.includes('\0')) invalid('NIGHTPROOF_DATA_DIR');

  const workers = env.NIGHTPROOF_WORKERS ?? '1';
  if (workers !== '1') invalid('NIGHTPROOF_WORKERS');

  const level = env.NIGHTPROOF_LOG_LEVEL ?? 'info';
  if (level !== 'debug' && level !== 'info' && level !== 'warn' && level !== 'error') {
    invalid('NIGHTPROOF_LOG_LEVEL');
  }

  const timeout = env.NIGHTPROOF_EXPERIMENT_TIMEOUT_MS ?? '30000';
  // Decimal integer syntax only: reject whitespace, exponents, fractions and coercion.
  if (timeout === '' || /\D/.test(timeout)) invalid('NIGHTPROOF_EXPERIMENT_TIMEOUT_MS');
  const experimentTimeoutMs = Number(timeout);
  if (
    !Number.isSafeInteger(experimentTimeoutMs) ||
    experimentTimeoutMs < 100 ||
    experimentTimeoutMs > 300000
  ) {
    invalid('NIGHTPROOF_EXPERIMENT_TIMEOUT_MS');
  }

  return {
    dataDir: resolve(dataDir),
    workers: 1,
    logLevel: level as LogLevel,
    experimentTimeoutMs,
  };
}
