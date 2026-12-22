import type { MutantResult } from './contracts.js';

export const OUTCOME_CLASSES = [
  'killed',
  'survived',
  'uncertain',
  'test-timeout',
  'case-timeout',
  'other-invalid',
] as const;
export type OutcomeClass = (typeof OUTCOME_CLASSES)[number];

/** Derived for reports only. The stored outcome of every timeout stays `invalid`. */
export function outcomeClass(result: Pick<MutantResult, 'outcome' | 'reason'>): OutcomeClass {
  if (result.outcome !== 'invalid') return result.outcome;
  if (result.reason === 'the whole run timed out') return 'case-timeout';
  return result.reason.startsWith('per-test timeout in ') ? 'test-timeout' : 'other-invalid';
}
export function isValidClass(name: OutcomeClass): boolean {
  return name === 'killed' || name === 'survived' || name === 'uncertain';
}
