import type { Mutant, TargetManifest } from './contracts.js';

/** Every supported mutation of a target at its pin, and every edit that was dropped. */
export interface Enumeration {
  all: Mutant[];
  rejected: TargetManifest['candidates']['rejected'];
}

export interface CallResult {
  outcome: 'generated' | 'no-answer' | 'refused-quota' | 'failed';
  durationMs: number;
  exitCode: number | null;
  resetsAt: string | null;
}

/** Campaign-wide control over model calls, used instead of a target's own limits. */
export interface CallGate {
  /** Why no call may be made now, or null. */
  blocked: () => { reason: 'deferred-quota' | 'call-cap'; retryAt: string | null } | null;
  /** A call that started but never finished has used up its attempt. */
  wasInterrupted: (mutantId: string, attempt: number) => boolean;
  started: (batchId: string, mutantId: string, attempt: number) => number;
  finished: (callId: number, result: CallResult) => void;
}

/** How a campaign observes and limits the pinned-target workflow it runs. */
export interface CampaignHooks {
  calls: CallGate;
  /** May be told the same fact again after a restart, and must then record it once. */
  observe: (kind: string, fields: Record<string, unknown>) => void;
  /** The campaign's frozen enumeration, which every batch of one target shares. */
  enumeration: Enumeration;
}
