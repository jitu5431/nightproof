import assert from 'node:assert/strict';
import { resolve, isAbsolute } from 'node:path';
import test from 'node:test';
import { parseConfig } from '../src/config.js';

await test('configuration defaults and unknown environment keys', () => {
  assert.deepEqual(parseConfig({ UNRELATED: 'ignored' }), {
    dataDir: resolve('.nightproof'),
    workers: 1,
    logLevel: 'info',
    experimentTimeoutMs: 30000,
  });
});

await test('configuration accepts supported explicit values and timeout boundaries', () => {
  for (const logLevel of ['debug', 'info', 'warn', 'error'] as const) {
    for (const timeout of ['100', '300000', '12345']) {
      const config = parseConfig({
        NIGHTPROOF_DATA_DIR: 'storage/data',
        NIGHTPROOF_WORKERS: '1',
        NIGHTPROOF_LOG_LEVEL: logLevel,
        NIGHTPROOF_EXPERIMENT_TIMEOUT_MS: timeout,
      });
      assert.equal(config.logLevel, logLevel);
      assert.equal(config.experimentTimeoutMs, Number(timeout));
      assert.equal(config.dataDir, resolve('storage/data'));
      assert.ok(isAbsolute(config.dataDir));
      assert.equal(config.workers, 1);
    }
  }
  const absolute = resolve('already-absolute');
  assert.equal(parseConfig({ NIGHTPROOF_DATA_DIR: absolute }).dataDir, absolute);
});

await test('invalid configuration errors name only the offending key, never its value', () => {
  const invalid: Record<string, string[]> = {
    NIGHTPROOF_DATA_DIR: ['', ' ', '\t\n', 'private-secret\0'],
    NIGHTPROOF_WORKERS: [
      '',
      ' ',
      '0',
      '2',
      '-1',
      '1.0',
      '1e0',
      '01',
      ' 1',
      '1 ',
      'NaN',
      'private-secret',
    ],
    NIGHTPROOF_LOG_LEVEL: ['', ' ', 'INFO', 'trace', 'info\n', 'private-secret'],
    NIGHTPROOF_EXPERIMENT_TIMEOUT_MS: [
      '',
      ' ',
      '\t',
      '\n',
      '99',
      '300001',
      '0',
      '-100',
      '+100',
      '100.0',
      '100.5',
      '.5',
      '1e3',
      '0x100',
      '0b1100100',
      '0o144',
      'NaN',
      'Infinity',
      '-Infinity',
      ' 100',
      '100 ',
      '100\n',
      '1_000',
      '9007199254740993',
      '9'.repeat(400),
      'private-secret',
    ],
  };
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values) {
      assert.throws(() => parseConfig({ [key]: value }), {
        name: 'Error',
        message: `Invalid configuration: ${key}`,
      });
    }
  }
});

await test('configuration does not mutate the supplied environment', () => {
  const env = Object.freeze({ NIGHTPROOF_WORKERS: '1', NIGHTPROOF_DATA_DIR: './data' });
  parseConfig(env);
  assert.deepEqual(env, { NIGHTPROOF_WORKERS: '1', NIGHTPROOF_DATA_DIR: './data' });
});
