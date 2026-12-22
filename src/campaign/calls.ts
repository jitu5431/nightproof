import type { CallGate, CallResult } from '../target/hooks.js';
import { nextAttemptAt } from '../target/quota.js';
import type { CampaignEvent, LogEvent } from './events.js';
import type { CampaignLedger, LedgerCall } from './ledger.js';

export interface CallPolicy {
  maxCallsPerHour: number;
  maxCallsTotal: number;
  backoffMs: number;
  maxBackoffMs: number;
}
const HOUR = 3600000;
const MAX_TRANSIENT_FAILURES = 5;
export const INTERRUPTED = 'interrupted';

/** Campaign-wide model limits. A started call counts even if its end was never seen. */
export class CampaignCalls implements CallGate {
  constructor(
    private readonly ledger: CampaignLedger,
    private readonly policy: CallPolicy,
    private readonly log: LogEvent,
    private readonly now: () => number = Date.now,
  ) {}

  /** After a restart: open calls are spent, and events missing after a crash are added once. */
  recover(events: readonly CampaignEvent[]): void {
    for (const call of this.ledger.calls())
      if (call.outcome === null) this.ledger.finishCall(call.id, INTERRUPTED, null, null);
    const logged = (kind: string): Set<unknown> =>
      new Set(events.filter((event) => event.kind === kind).map((event) => event['callId']));
    const started = logged('model-call-started');
    const finished = logged('model-call-finished');
    const interrupted = logged('model-call-interrupted');
    for (const call of this.ledger.calls()) {
      if (!started.has(call.id)) this.logStart(call, true);
      if (call.outcome === INTERRUPTED) {
        if (!interrupted.has(call.id)) this.log('model-call-interrupted', describe(call));
      } else if (!finished.has(call.id)) this.logEnd(call, true);
    }
  }

  wasInterrupted(mutantId: string, attempt: number): boolean {
    return this.ledger
      .calls()
      .some(
        (call) =>
          call.mutant === mutantId && call.attempt === attempt && call.outcome === INTERRUPTED,
      );
  }

  blocked(): ReturnType<CallGate['blocked']> {
    const calls = this.ledger.calls();
    if (this.ledger.get('generationDisabled') !== null || calls.length >= this.policy.maxCallsTotal)
      return { reason: 'call-cap', retryAt: null };
    const now = this.now();
    const pausedUntil = this.ledger.get('pausedUntil');
    if (pausedUntil !== null) {
      if (Date.parse(pausedUntil) > now) return { reason: 'deferred-quota', retryAt: pausedUntil };
      this.ledger.set('pausedUntil', null);
      this.log('generation-resumed', { pausedUntil });
    }
    const recent = calls.filter((call) => Date.parse(call.started_at) > now - HOUR);
    const oldest = recent.at(-this.policy.maxCallsPerHour);
    if (!oldest) return null;
    const retryAt = new Date(Date.parse(oldest.started_at) + HOUR).toISOString();
    return { reason: 'deferred-quota', retryAt };
  }

  /** How many calls could be made right now. */
  available(): number {
    if (this.blocked() !== null) return 0;
    const calls = this.ledger.calls();
    const recent = calls.filter((call) => Date.parse(call.started_at) > this.now() - HOUR);
    return Math.min(
      this.policy.maxCallsPerHour - recent.length,
      this.policy.maxCallsTotal - calls.length,
    );
  }

  started(batchId: string, mutantId: string, attempt: number): number {
    const at = new Date(this.now()).toISOString();
    const id = this.ledger.startCall(batchId, mutantId, attempt, at);
    const call = this.ledger.calls().find((item) => item.id === id);
    if (call) this.logStart(call, false);
    return id;
  }

  finished(id: number, result: CallResult): void {
    this.ledger.finishCall(id, result.outcome, result.durationMs, result.exitCode);
    const call = this.ledger.calls().find((item) => item.id === id);
    if (call) this.logEnd(call, false);
    if (result.outcome === 'generated' || result.outcome === 'no-answer') {
      this.ledger.set('transientFailures', null);
      this.ledger.set('refusals', null);
      return;
    }
    if (result.outcome === 'refused-quota') {
      const refusals = Number(this.ledger.get('refusals') ?? 0) + 1;
      this.ledger.set('refusals', String(refusals));
      this.pause('quota refusal', refusals, result.resetsAt);
      return;
    }
    const failures = Number(this.ledger.get('transientFailures') ?? 0) + 1;
    this.ledger.set('transientFailures', String(failures));
    if (failures < MAX_TRANSIENT_FAILURES) {
      this.pause('transient failure', failures, null);
      return;
    }
    const reason = `${String(failures)} consecutive transient failures`;
    this.ledger.set('generationDisabled', reason);
    this.log('generation-disabled', { reason });
  }

  private pause(reason: string, count: number, resetsAt: string | null): void {
    const policy = { ...this.policy, maxWaitMs: 0, maxRetries: 0 };
    const until = nextAttemptAt(policy, count, resetsAt, this.now());
    this.ledger.set('pausedUntil', until);
    this.log('generation-paused', { reason, count, until });
  }
  private logStart(call: LedgerCall, reconciled: boolean): void {
    this.log('model-call-started', { ...describe(call), reconciled });
  }
  private logEnd(call: LedgerCall, reconciled: boolean): void {
    this.log('model-call-finished', {
      ...describe(call),
      outcome: call.outcome,
      durationMs: call.duration_ms ?? 0,
      exitCode: call.exit_code,
      reconciled,
    });
  }
}

/** Metadata only: never the prompt or the reply. */
function describe(call: LedgerCall): Record<string, unknown> {
  const { id, batch, mutant, attempt, started_at } = call;
  return { callId: id, batchId: batch, mutantId: mutant, attempt, startedAt: started_at };
}
