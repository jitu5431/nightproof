import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogger, type LogLevel } from '../src/logging.js';

const instant = '2026-01-02T03:04:05.006Z';
function capture(level: LogLevel = 'debug', secrets: readonly string[] = []) {
  const lines: string[] = [];
  const logger = createLogger({
    level,
    secrets,
    clock: () => new Date(instant),
    sink: (line) => {
      lines.push(line);
    },
  });
  return { logger, lines };
}
function parsed(lines: string[], index = 0): Record<string, unknown> {
  const line = lines[index];
  assert.ok(line !== undefined);
  return JSON.parse(line) as Record<string, unknown>;
}

await test('logger emits exact ISO timestamps, levels, structured fields and single-line JSON', () => {
  const { logger, lines } = capture();
  logger.info('hello\nworld', { count: 2, ok: true, empty: null, level: 'not-the-level' });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0]?.includes('\n'));
  assert.deepEqual(parsed(lines), {
    timestamp: instant,
    level: 'info',
    message: 'hello\nworld',
    fields: { count: 2, ok: true, empty: null, level: 'not-the-level' },
  });
  logger.debug('no metadata');
  assert.deepEqual(parsed(lines, 1), {
    timestamp: instant,
    level: 'debug',
    message: 'no metadata',
  });
});

await test('logger filters each threshold and defaults to info', () => {
  const levels: LogLevel[] = ['debug', 'info', 'warn', 'error'];
  for (const [index, threshold] of levels.entries()) {
    const { logger, lines } = capture(threshold);
    for (const level of levels) logger[level](level);
    assert.deepEqual(
      lines.map((line) => (JSON.parse(line) as { level: string }).level),
      levels.slice(index),
    );
  }
  const lines: string[] = [];
  const logger = createLogger({
    sink: (line) => {
      lines.push(line);
    },
  });
  logger.debug('not emitted');
  logger.info('emitted');
  assert.equal(lines.length, 1);
});

await test('sensitive keys are redacted recursively including nested arrays without mutation', () => {
  const metadata = Object.freeze({
    users: Object.freeze([
      Object.freeze({
        name: 'safe',
        api_key: 'hidden-a',
        password: 'hidden-b',
        nested: Object.freeze([
          Object.freeze({
            accessToken: 'hidden-c',
            Authorization: 'hidden-d',
            'Set-Cookie': 'hidden-e',
            credentials: { user: 'hidden-f' },
            private_key: 'hidden-g',
            session_id: 'hidden-h',
          }),
        ]),
      }),
    ]),
    secret: 'hidden-i',
  });
  const before = JSON.stringify(metadata);
  const { logger, lines } = capture();
  logger.info('safe', metadata);
  assert.ok(!lines[0]?.includes('hidden-'));
  assert.ok(lines[0]?.includes('safe'));
  assert.equal(JSON.stringify(metadata), before);
  assert.deepEqual(parsed(lines).fields, {
    users: [
      {
        name: 'safe',
        api_key: '[REDACTED]',
        password: '[REDACTED]',
        nested: [
          {
            accessToken: '[REDACTED]',
            Authorization: '[REDACTED]',
            'Set-Cookie': '[REDACTED]',
            credentials: '[REDACTED]',
            private_key: '[REDACTED]',
            session_id: '[REDACTED]',
          },
        ],
      },
    ],
    secret: '[REDACTED]',
  });
});

await test('configured secrets are literal, copied, and redacted in messages, keys and values', () => {
  const secrets = ['known.*[value]', 'overlap', 'overlap-long', ''];
  const { logger, lines } = capture('debug', secrets);
  secrets.length = 0;
  logger.warn('known.*[value] overlap-long', {
    'prefix-known.*[value]': ['known.*[value]', { text: 'overlap-long' }],
  });
  assert.deepEqual(parsed(lines), {
    timestamp: instant,
    level: 'warn',
    message: '[REDACTED] [REDACTED]',
    fields: { 'prefix-[REDACTED]': ['[REDACTED]', { text: '[REDACTED]' }] },
  });
});

await test('common bearer credentials, credentialed URLs and textual credentials are redacted', () => {
  const { logger, lines } = capture();
  logger.info(
    'request Bearer abc.DEF-123+/= https://alice:password123@example.com/path password=hunter2',
    {
      text: 'bearer another-token postgres://dbuser:dbpassword@localhost/db api_key="some secret"',
    },
  );
  const output = lines.join('');
  for (const secret of [
    'abc.DEF-123',
    'alice',
    'password123',
    'hunter2',
    'another-token',
    'dbuser',
    'dbpassword',
    'some secret',
  ]) {
    assert.ok(!output.includes(secret), secret);
  }
  assert.ok(output.includes('example.com/path'));
});

await test('Errors never expose messages, stacks, custom names or additional properties', () => {
  const { logger, lines } = capture();
  const error = Object.assign(new Error('unknown-private-message'), {
    name: 'private-name',
    extra: 'private-extra',
  });
  error.stack = 'private-stack';
  logger.error('operation failed', { error, nested: [error] });
  assert.ok(!lines.join('').includes('private-'));
  assert.deepEqual(parsed(lines).fields, {
    error: { name: 'Error', message: '[REDACTED]' },
    nested: [{ name: 'Error', message: '[REDACTED]' }],
  });
});

await test('cycles, bigint, shared references, getters and toJSON cannot crash or leak', () => {
  const { logger, lines } = capture();
  const shared = { value: 'safe' };
  let getterCalls = 0;
  const data: Record<string, unknown> = {
    large: 12345678901234567890n,
    first: shared,
    second: shared,
    toJSON: () => {
      throw new Error('must not execute');
    },
  };
  data.self = data;
  data.array = [data];
  Object.defineProperty(data, 'getter', {
    enumerable: true,
    get: () => {
      getterCalls++;
      throw new Error('private');
    },
  });
  assert.doesNotThrow(() => {
    logger.info('safe', data);
  });
  assert.equal(getterCalls, 0);
  assert.deepEqual(parsed(lines).fields, {
    large: '12345678901234567890',
    first: shared,
    second: shared,
    toJSON: '[function]',
    self: '[Circular]',
    array: ['[Circular]'],
    getter: '[Unavailable]',
  });
  assert.equal(data.self, data);
});

await test('hostile objects, deep metadata and failing sinks or clocks do not throw', () => {
  const { logger, lines } = capture();
  const hostile = new Proxy(
    {},
    {
      ownKeys: () => {
        throw new Error('private');
      },
    },
  );
  assert.doesNotThrow(() => {
    logger.info('safe', { hostile });
  });
  assert.deepEqual(parsed(lines).fields, { hostile: '[Unavailable]' });
  let deep: Record<string, unknown> = {};
  for (let i = 0; i < 100; i++) deep = { child: deep };
  assert.doesNotThrow(() => {
    logger.info('safe', deep);
  });
  assert.ok(lines[1]?.includes('[MaxDepth]'));
  assert.doesNotThrow(() => {
    createLogger({
      sink: () => {
        throw new Error('offline');
      },
    }).info('safe');
  });
  assert.doesNotThrow(() => {
    createLogger({ clock: () => new Date('invalid') }).info('safe');
  });
});
