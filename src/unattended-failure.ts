/** The entry to the failure table (ADR 0522): which family a caught failure is, where a stage sends it, and whether a read counts it as
 *  unreadable. It judges by type alone (ADR 0444 決定1) and touches no DB, clock or I/O. */
import { FAILURE_FAMILY, type FailureFamily } from "./failure-family.js";
import { BUNDLES, FAILED_READS, FAILURE_TABLE } from "./failure-table.js";
import type { WorkspaceConfig } from "./workspace.js";

type Stage = keyof typeof FAILURE_TABLE;

/** ADR 0329 決定10: 落ちた項の説明と場所を pickup / 解除で共有する。作るのは `of` だけ。 */
export class PickupGateError extends Error {
  private constructor(readonly place: WorkspaceConfig, cause: unknown, describe?: string) {
    super(`${cause instanceof Error ? cause.message : String(cause)}${describe ? `\n\nThe check that failed: ${describe}` : ""}`, { cause });
  }

  /** What to throw for a check that failed at `place`: the wrapper, or `cause` itself when the table lets its family through. */
  static of(place: WorkspaceConfig, cause: unknown, describe?: string): unknown {
    return FAILURE_TABLE.gateWrapper[failureFamilyOf(cause)].to === "passOn" ? cause : new PickupGateError(place, cause, describe);
  }
}

/** ADR 0522 決定2・5: the family of a failure; the gate's wrapper is read through to its cause. */
export function failureFamilyOf(error: unknown): FailureFamily {
  const cause = error instanceof PickupGateError ? error.cause : error;
  if (!(cause instanceof Error)) return "unclassified";
  return (cause.constructor as { [FAILURE_FAMILY]?: FailureFamily })[FAILURE_FAMILY] ?? "unclassified";
}

/** `error` as caught, `cause` what the gate's wrapper held (else `error`), and the place the wrapper carried. */
export type Failure = { error: unknown; cause: unknown; place?: WorkspaceConfig };

/** A stage's own execution of each destination its column names. `passOn` needs none. */
type Hands<S extends Stage, R> = {
  [D in Exclude<(typeof FAILURE_TABLE)[S][FailureFamily]["to"], "passOn">]: (failure: Failure) => R;
};

/** Where the stage's column sends `error`; a stage in `BUNDLES` looks into a bundle. */
function destinationOf(stage: Stage, error: unknown): string {
  const bundle = BUNDLES[stage];
  if (bundle && error instanceof AggregateError && error.errors.some((inner) => destinationOf(stage, inner) === bundle.to)) return bundle.to;
  return FAILURE_TABLE[stage][failureFamilyOf(error)].to;
}

/** ADR 0522 決定5: hands a caught failure to the table and runs the destination it names; `passOn` rethrows the failure as it was caught. */
export function settleFailure<S extends Stage, R>(stage: S, error: unknown, hands: Hands<S, R>): R {
  const to = destinationOf(stage, error);
  if (to === "passOn") throw error;
  const failure = error instanceof PickupGateError ? { error, cause: error.cause, place: error.place } : { error, cause: error };
  return (hands as Record<string, (failure: Failure) => R>)[to]!(failure);
}

/** The execution of the `quietHand` stage, whose catches are in more than one module and share it (ADR 0522 決定5), and of `workbenchRefRemoval`,
 *  which does the same. */
export const QUIETLY = { goOn: () => {} };

/** The execution of the `loggedHand` stage, whose catches are in more than one module too: `failure` says which hand failed. */
export const loggedAs = (failure: string) => ({ logged: ({ error }: Failure) => console.error(`${failure}:`, error) });

type Read = keyof typeof FAILED_READS;

/** What a read answers: the value, or the failure that made it unreadable. */
export type ReadResult<T> = { ok: true; value: T } | { ok: false; reason: unknown };

function unreadable(read: Read, reason: unknown): { ok: false; reason: unknown } {
  if (!(failureFamilyOf(reason) in FAILED_READS[read])) throw reason;
  return { ok: false, reason };
}

/** ADR 0522 決定6: runs a read and answers with a value; a failure the read does not count as unreadable is rethrown as it was thrown.
 *  In a transaction, only before its first write: a failure turned into a value does not roll the write back. */
export function tryRead<T>(read: Read, run: () => T): ReadResult<T> {
  try {
    return { ok: true, value: run() };
  } catch (reason) {
    return unreadable(read, reason);
  }
}

/** `tryRead` for a read that is awaited. When a synchronous step has to follow the await, run that step through `tryRead` with the same read. */
export async function tryReadAsync<T>(read: Read, run: () => Promise<T>): Promise<ReadResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (reason) {
    return unreadable(read, reason);
  }
}
