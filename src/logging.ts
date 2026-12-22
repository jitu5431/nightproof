export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export interface LoggerOptions {
  level?: LogLevel;
  secrets?: readonly string[];
  sink?: (line: string) => void;
  clock?: () => Date;
}
export type Logger = Record<LogLevel, (message: string, fields?: Record<string, unknown>) => void>;

const REDACTED = '[REDACTED]';
const priorities: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const sensitiveKey = (key: string): boolean =>
  /token|apikey|password|passwd|passphrase|secret|authorization|cookie|credential|privatekey|accesskey|sessionid/i.test(
    key.replace(/[^a-z0-9]/gi, ''),
  );

/** Emits one JSON object per line, with metadata isolated under `fields`. */
export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = priorities[options.level ?? 'info'];
  const sink =
    options.sink ??
    ((line: string) => {
      process.stdout.write(`${line}\n`);
    });
  const clock = options.clock ?? (() => new Date());
  // Copy caller-owned data; longer secrets first prevents partial overlap leaks.
  const secrets = [...(options.secrets ?? [])]
    .filter((secret) => secret.length > 0)
    .sort((a, b) => b.length - a.length);
  const redactText = (text: string): string => {
    let result = text
      .replace(
        /\b[a-z][a-z0-9+.-]*:\/\/[^\s/]*@/gi,
        (match) => `${match.slice(0, match.indexOf('://') + 3)}${REDACTED}@`,
      )
      .replace(/\bbearer\s+[^\s,;"'<>]+/gi, `Bearer ${REDACTED}`)
      .replace(
        /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|authorization|cookie|credentials?)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
        REDACTED,
      );
    for (const secret of secrets) result = result.split(secret).join(REDACTED);
    return result;
  };

  const sanitize = (value: unknown, ancestors: Set<object>, depth: number): unknown => {
    if (typeof value === 'string') return redactText(value);
    if (typeof value === 'bigint') return redactText(value.toString());
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value !== 'object') return `[${typeof value}]`;
    if (depth > 30) return '[MaxDepth]';
    if (ancestors.has(value)) return '[Circular]';
    ancestors.add(value);
    try {
      // Error messages/stacks may contain arbitrary secrets. Never inspect either.
      if (value instanceof Error) return { name: 'Error', message: REDACTED };
      if (value instanceof Date) return redactText(Date.prototype.toISOString.call(value));
      if (Array.isArray(value)) {
        const items: unknown[] = [];
        for (let i = 0; i < value.length; i++) {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
          items.push(
            descriptor && 'value' in descriptor
              ? sanitize(descriptor.value, ancestors, depth + 1)
              : '[Unavailable]',
          );
        }
        return items;
      }
      const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(value)) {
        const safeKey = redactText(key);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        const safeValue = sensitiveKey(key)
          ? REDACTED
          : descriptor && 'value' in descriptor
            ? sanitize(descriptor.value, ancestors, depth + 1)
            : '[Unavailable]';
        // Redacted keys can collide; keep a conservative placeholder on collision.
        result[safeKey] = Object.hasOwn(result, safeKey) ? REDACTED : safeValue;
      }
      return result;
    } catch {
      return '[Unavailable]';
    } finally {
      ancestors.delete(value);
    }
  };

  const emit = (level: LogLevel, message: string, fields?: Record<string, unknown>): void => {
    if (priorities[level] < threshold) return;
    try {
      const entry: Record<string, unknown> = {
        timestamp: clock().toISOString(),
        level,
        message: redactText(message),
      };
      if (fields !== undefined) entry.fields = sanitize(fields, new Set(), 0);
      sink(JSON.stringify(entry));
    } catch {
      // Logging (including hostile metadata, clocks or failing sinks) must not
      // interrupt application execution. Never print an unsafe fallback payload.
    }
  };
  return {
    debug: (message, fields) => {
      emit('debug', message, fields);
    },
    info: (message, fields) => {
      emit('info', message, fields);
    },
    warn: (message, fields) => {
      emit('warn', message, fields);
    },
    error: (message, fields) => {
      emit('error', message, fields);
    },
  };
}
