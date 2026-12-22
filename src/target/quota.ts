import { z } from 'zod';
import { commandSucceeded, type CommandResult } from '../execution/process.js';
import type { TargetConfig } from './config.js';

export interface QuotaRefusal {
  message: string;
  /** Null when the provider gave no reset time. */
  resetsAt: string | null;
}

const UNITS: Record<string, number> = { d: 86400000, h: 3600000, m: 60000, s: 1000 };
const failureSchema = z.object({ exit_classification: z.literal('failure'), error: z.string() });
const QUOTA =
  /quota|rate.?limit|usage limit|hit your limit|limit reached|too many requests|\b429\b/i;

/** Read "resets in 4d 11h (2026-12-27 04:02)"; the clock time is local to this machine. */
export function resetTime(message: string, now: number): string | null {
  const clock = /\((\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)\)/.exec(message);
  if (clock) {
    const [year = 0, month = 1, day = 1, hour = 0, minute = 0] = clock.slice(1).map(Number);
    return new Date(year, month - 1, day, hour, minute).toISOString();
  }
  const start = /resets? in /i.exec(message);
  const ms = start ? spanMs(message.slice(start.index + start[0].length)) : 0;
  return ms > 0 ? new Date(now + ms).toISOString() : null;
}

/** The leading duration in words such as "4d 11h" or "45 seconds"; 0 if there is none. */
function spanMs(text: string): number {
  let total = 0;
  let count: number | null = null;
  for (const word of text.split(' ')) {
    const [, digits, unit] = /^(\d{1,6})?([dhms])?/i.exec(word) ?? [];
    if (digits !== undefined) count = Number(digits);
    if (count === null) break;
    if (unit === undefined) continue;
    total += count * (UNITS[unit.toLowerCase()] ?? 0);
    count = null;
  }
  return total;
}

/** The provider's refusal in a failed receipt, or null if it failed for any other reason. */
export function quotaRefusal(receipt: CommandResult): QuotaRefusal | null {
  if (commandSucceeded(receipt) || receipt.timedOut) return null;
  let reply: unknown;
  try {
    reply = JSON.parse(receipt.stdout);
  } catch {
    return null;
  }
  const failure = failureSchema.safeParse(reply);
  if (!failure.success || !QUOTA.test(failure.data.error)) return null;
  const message = failure.data.error.slice(0, 500);
  return { message, resetsAt: resetTime(message, Date.parse(receipt.finishedAt)) };
}

/** The stated reset time if it is still ahead, otherwise a doubling, bounded backoff. */
export function nextAttemptAt(
  policy: TargetConfig['quota'],
  refusals: number,
  resetsAt: string | null,
  now: number,
): string {
  if (resetsAt !== null && Date.parse(resetsAt) > now) return resetsAt;
  const backoff = Math.min(policy.backoffMs * 2 ** (refusals - 1), policy.maxBackoffMs);
  return new Date(now + backoff).toISOString();
}

export const quotaLogSchema = z.object({
  refusals: z.array(
    z.object({
      mutantId: z.string(),
      attempt: z.int(),
      at: z.iso.datetime(),
      message: z.string(),
      resetsAt: z.iso.datetime().nullable(),
      retryAt: z.iso.datetime(),
    }),
  ),
  /** Idle time, which is never counted as work. */
  waiting: z.array(z.object({ from: z.iso.datetime(), to: z.iso.datetime(), ms: z.number() })),
});
export type QuotaLog = z.infer<typeof quotaLogSchema>;
