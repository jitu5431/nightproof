/** A failure after which nothing may continue or restart by itself. */
export class IntegrityError extends Error {
  override name = 'IntegrityError';
}

/** Ownership of a process could not be proven, so nothing was signalled. */
export class UncertainOrphanError extends IntegrityError {
  override name = 'UncertainOrphanError';
}

// Omega reports only the message of a failed role, so batches are classified by message.
const PREFIX = 'integrity failure: ';
const PATTERNS = [
  /^integrity failure: /,
  /identity (changed|mismatch)/i,
  /commit mismatch|used another target/i,
  /hash mismatch|integrity violation/i,
  /differs from the planned clean tree/i,
  /inputs? changed/i,
  /the sandbox did not start/i,
  /active owner|lock is unavailable/i,
  /disagree/i,
  /not a pinned mutation/i,
  /Incompatible experiment checkpoint|lacks a finished checkpoint/i,
];

/** The same failure as an error whose message alone still identifies it. */
export function asIntegrityFailure(error: unknown): unknown {
  if (!isIntegrityFailure(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  // Omega returns a marked failure as an ordinary error, which becomes one of these again.
  const marked = message.startsWith(PREFIX) ? message : `${PREFIX}${message}`;
  return new IntegrityError(marked, { cause: error });
}

export function isIntegrityFailure(error: unknown): boolean {
  if (error instanceof IntegrityError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return PATTERNS.some((pattern) => pattern.test(message));
}
