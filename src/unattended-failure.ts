/** The entry to the failure table (ADR 0522): which family a caught failure is, and where a stage sends it. It judges by type alone
 *  (ADR 0444 決定1) and touches no DB, clock or I/O. */
import { FAILURE_FAMILY, type FailureFamily } from "./failure-family.js";
import { FAILURE_TABLE } from "./failure-table.js";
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
type Failure = { error: unknown; cause: unknown; place?: WorkspaceConfig };

/** A stage's own execution of each destination its column names. `passOn` needs none. */
type Hands<S extends Stage, R> = {
  [D in Exclude<(typeof FAILURE_TABLE)[S][FailureFamily]["to"], "passOn">]: (failure: Failure) => R;
};

/** ADR 0522 決定5: hands a caught failure to the table and runs the destination it names; `passOn` rethrows the failure as it was caught. */
export function settleFailure<S extends Stage, R>(stage: S, error: unknown, hands: Hands<S, R>): R {
  const { to } = FAILURE_TABLE[stage][failureFamilyOf(error)];
  if (to === "passOn") throw error;
  const failure = error instanceof PickupGateError ? { error, cause: error.cause, place: error.place } : { error, cause: error };
  return (hands as Record<string, (failure: Failure) => R>)[to]!(failure);
}
