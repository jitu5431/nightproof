import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fsyncSync,
  existsSync,
  realpathSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';

export function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
export function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

/** File and directory fsync before returning; a receipt never references a partial write. */
export function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
  const directory = openSync(dirname(path), 'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}
export function writeJson(path: string, value: unknown): void {
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}
export function readJson<T>(path: string, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(readText(path)) as unknown);
}

export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  let ancestor = absolute;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  return join(realpathSync(ancestor), relative(ancestor, absolute));
}

export function assertRunId(id: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id))
    throw new Error('Run ID must be a 1–64 character safe identifier');
}

/** Separate SQLite lock: exclusive invocation ownership, automatically released on crash. */
export function acquireRunLock(directory: string): () => void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'lock.sqlite');
  const db = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE;');
  } catch {
    db.close();
    throw new Error('Run already has an active owner or its lock is unavailable');
  }
  return () => {
    db.exec('ROLLBACK');
    db.close();
  };
}
